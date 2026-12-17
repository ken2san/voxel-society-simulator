// --- 落下先が安全か（抜け出せるか）判定 ---

import { worldData, worldTime, BLOCK_TYPES, ITEM_TYPES, blockMaterials, gridSize, findGroundY, addBlock, removeBlock, spawnCharacter, maxHeight, pickDistrictMoveTargetForCharacter, forEachWorldKeyOfTypes, addDecompositionSite, registerHouseRecord, getDistrictIndexForPosition, getLocalBuildingCultureSummary, worldFunctionalStructures, registerFunctionalStructure, findFunctionalStructureSpot, getWorkshopEfficiencyBonus, recordWorkshopUse, camera, renderer } from './world.js';
import { decideNextAction_rulebase } from './sim-core/AI_rulebase.js';
import { decideNextAction_utility } from './sim-core/AI_utility.js';
import { chooseClosestTarget, simpleNeedsPriority } from './character_ai.js';
import { getSimulationIO, gridToWorldPosition } from './sim-core/interfaces.js';
import { getActiveSkin } from './character-skins.js';
import { playSound } from './sim-core/sound-system.js';
import { isGeneratedItem, generatedItems, getItemVector, getItemDepth, combineItemVectors, registerGeneratedItem, getItemDisplayName, MAX_CREATION_DEPTH } from './sim-core/item-genesis.js';

function simIO() {
    return getSimulationIO();
}

// --- Helper: world object position to screen position ---
function toScreenPosition(obj, camera, canvas = null) {
    return simIO().toScreenPosition(obj, camera, canvas);
}

// --- Birth / Death CSS effect (zero per-frame cost) ---
function spawnScreenEffect(x, y, type) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.showEffects === false) return;
    const el = document.createElement('div');
    el.className = `event-effect event-effect-${type}`;
    el.textContent = type === 'birth' ? '👶✨' : type === 'grow' ? '🌟' : type === 'bond' ? '💞' : '💨';
    el.style.left = x + 'px';
    el.style.top  = y + 'px';
    document.body.appendChild(el);
    el.addEventListener('animationend', () => { if (el.parentNode) el.parentNode.removeChild(el); }, { once: true });
}
// charactersはグローバル参照のまま（循環参照回避のため）


// 家タイプごとの設定（今後拡張しやすい形で）
const HOME_TYPES = {
    wood: {
        bed: null,
        wall: 'HOUSE_WALL',
        roof: 'HOUSE_ROOF',
        wallPositions: [{dx: 0, dy: 0, dz: 0}],
        roofPosition: {dx: 0, dy: 1, dz: 0}
    },
    stone: {
        bed: null,
        wall: 'STONE_WALL',
        roof: 'DARK_ROOF',
        wallPositions: [{dx: 0, dy: 0, dz: 0}],
        roofPosition: {dx: 0, dy: 1, dz: 0}
    },
    underground: {
        bed: 'BED',
        wall: 'HOUSE_WALL',
        roof: null
    }
};

function getFoodBlockTypeIds() {
    return Object.values(BLOCK_TYPES)
        .filter(type => type?.isEdible)
        .map(type => type.id);
}

function getWoodBlockTypeIds() {
    return [BLOCK_TYPES.WOOD?.id, BLOCK_TYPES.LEAF?.id].filter(id => id !== undefined && id !== null);
}

function getStoneBlockTypeIds() {
    return Object.values(BLOCK_TYPES)
        .filter(type => type?.diggable && typeof type.name === 'string' && (type.name === 'Stone' || type.name.includes('Stone') || type.name === 'STONE'))
        .map(type => type.id);
}

function getCurioBlockTypeIds() {
    return Object.values(BLOCK_TYPES).filter(type => type?.isCurioBlock).map(type => type.id);
}

function getDiggableBlockTypeIds() {
    return Object.values(BLOCK_TYPES)
        .filter(type => type?.diggable)
        .map(type => type.id);
}

let _blockTypeByIdCache = null;
let _passableBlockIdCache = null;

function getBlockTypeByIdCached(blockId) {
    if (!_blockTypeByIdCache) {
        _blockTypeByIdCache = new Map(Object.values(BLOCK_TYPES).map(type => [type.id, type]));
    }
    return _blockTypeByIdCache.get(blockId);
}

function getPassableBlockIdsCached() {
    if (!_passableBlockIdCache) {
        _passableBlockIdCache = new Set(
            Object.values(BLOCK_TYPES)
                .filter(type => type && (
                    type.name === 'Air'
                    || type.name === 'Leaf'
                    || type.name === 'Fruit'
                    || type.isBed
                    || type.isHouseWall
                ))
                .map(type => type.id)
        );
        if (BLOCK_TYPES.AIR?.id !== undefined) _passableBlockIdCache.add(BLOCK_TYPES.AIR.id);
    }
    return _passableBlockIdCache;
}

class Character {
    // --- 家完成処理の共通化 ---
    completeHomeBuild(type, pos) {
        // type: 'wood' | 'stone' | 'underground'
        // pos: {x, y, z}
        const config = HOME_TYPES[type];
        const bedBlock = config.bed ? BLOCK_TYPES[config.bed] : null;
        const wallBlock = BLOCK_TYPES[config.wall];
        const roofBlock = config.roof ? BLOCK_TYPES[config.roof] : null;
        if (typeof addBlock === 'function' && bedBlock) {
            addBlock(pos.x, pos.y, pos.z, bedBlock, true);
            this.log('Placed bed block at', pos);
        }
        // Build the compact silhouette from the configured body/roof offsets.
        if (wallBlock) {
            if (type === 'wood' || type === 'stone') {
                // Place the single grounded body block for the tiny home.
                // Register the emergent cultural house record ONLY when the wall
                // tile is actually empty and placed (prevents orphan/overwritten
                // records), right before addBlock() so initial visuals receive it.
                for (const rel of config.wallPositions) {
                    const wx = pos.x + rel.dx, wy = pos.y + (rel.dy || 0), wz = pos.z + rel.dz;
                    const key = `${wx},${wy},${wz}`;
                    if (!worldData.has(key)) {
                        if (rel.dx === 0 && (rel.dy || 0) === 0 && rel.dz === 0) {
                            const { style, cultureSnapshot } = this._deriveCulturalBuildingStyle(pos);
                            registerHouseRecord(wx, wy, wz, {
                                homeType: type,
                                style,
                                cultureSnapshot,
                                builderId: this.id,
                                builderEnergy: Math.round(Number(this.needs?.energy ?? 0)),
                                builderAdaptRest: Math.round((Number(this.adaptiveTendencies?.rest) || 0) * 1000) / 1000,
                                districtIndex: typeof getDistrictIndexForPosition === 'function'
                                    ? getDistrictIndexForPosition(pos)
                                    : 0,
                                builtAt: worldTime,
                            });
                        }
                        addBlock(wx, wy, wz, wallBlock, true);
                        this.log('Placed wall block at', { x: wx, y: wy, z: wz });
                    }
                }
                // Place the roof directly above the body block.
                if (config.roofPosition && roofBlock) {
                    const rx = pos.x + config.roofPosition.dx, ry = pos.y + config.roofPosition.dy, rz = pos.z + config.roofPosition.dz;
                    const roofKey = `${rx},${ry},${rz}`;
                    if (!worldData.has(roofKey)) {
                        addBlock(rx, ry, rz, roofBlock, true);
                        this.log('Placed roof block at', { x: rx, y: ry, z: rz });
                    }
                }
            } else if (type === 'underground') {
                // Underground shelter: no wall block placed above the ChargeStone.
                // findDiggableShelterSpot requires air at pos.y+1, so placing a wall
                // there would always be a floating block with nothing below it.
                // isSafe() for the occupant comes from surrounding terrain, not this wall.
            }
        }
        // 完了共通処理
        // 旧ベッドを削除（引っ越し・建て替えで古いBEDが残らないように）
        if (this.homePosition) {
            const oldKey = `${this.homePosition.x},${this.homePosition.y},${this.homePosition.z}`;
            const oldBlock = worldData.get(oldKey);
            if (oldBlock && (typeof oldBlock === 'number' ? oldBlock : oldBlock.id) === BLOCK_TYPES.BED.id) {
                removeBlock(this.homePosition.x, this.homePosition.y, this.homePosition.z);
                this.log('Removed old bed at', this.homePosition);
            }
        }
        this.homePosition = pos;
        this.provisionalHome = null;
        if (type === 'wood' || type === 'stone') {
            this.buildCount = (this.buildCount || 0) + 1;
            this._tryEmergeWorkshop(pos);
        }
        this.learn && this.learn({ type: 'BUILT_HOME' });
        // フラグリセット
        if (type === 'underground') {
            this._diggingShelter = false;
            this._shelterLocation = null;
            this._provisionalHomeCount = 0;
            this.showActionIcon('🏠✨', 3.0);
        } else if (type === 'stone') {
            this._buildingStoneHome = false;
            this._stoneHomeLocation = null;
            this._provisionalHomeCount = 0;
            this.showActionIcon('🏠🗿', 3.0);
        } else if (type === 'wood') {
            // 木の家完成時はインベントリクリア処理を削除（buildHome内で既に処理済み）
            this.showActionIcon('🏠', 3.0);
        }
        this.triggerMicroGesture('celebrate', type === 'underground' ? 0.8 : 1.05, type === 'underground' ? 0.9 : 1.15);
        this.log(`Construction complete! type=${type} buildCount=${this.buildCount || 0}`, this.homePosition);
        this._buildingProgress = 0;
        this._buildingStage = 0;
        this._preBuildHabits = null;
        this._preBuildHabitsAt = null;
        this._diggingProgress = 0;
        this._diggingStage = 0;
        this.state = 'idle';
        this.action = null;
        this.actionCooldown = (type === 'wood') ? 3.0 : 1.0;
    }
    // --- 夜間に安全かどうか判定 ---
    isSafe(isNight) {
        if (!isNight) return true;
        // 頭上2マス以内にブロックがあれば安全
        for (let i = 1; i <= 2; i++) {
            const above = worldData.get(`${this.gridPos.x},${this.gridPos.y + i},${this.gridPos.z}`);
            if (above && ((typeof above === 'object' && above.cave) || (typeof above === 'number' && above !== BLOCK_TYPES.AIR.id))) {
                return true;
            }
        }
        // 現在地が洞窟エアブロックなら安全
        const here = worldData.get(`${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`);
        if (here && typeof here === 'object' && here.cave) return true;
        return false;
    }

    releaseCurrentActionReservation() {
        try {
            const target = this.action?.target;
            if (target && target.x !== undefined && target.y !== undefined && target.z !== undefined) {
                Character.releaseReservation(`${target.x},${target.y},${target.z}`, this.id);
            }
        } catch (e) { /* ignore */ }
    }

    // Consolidate repeated idle-transition logic used across action handlers.
    setIdleState({ clearAction = false, cooldown = null } = {}) {
        this.state = 'idle';
        if (clearAction) {
            this.releaseCurrentActionReservation();
            Character.releaseReservationsByOwner(this.id, this._reservedSidestepKey ? [this._reservedSidestepKey] : []);
            this.action = null;
        }
        if (cooldown !== null) this.actionCooldown = cooldown;
    }

    setNavigationTarget(targetPos) {
        if (targetPos && targetPos.x !== undefined && targetPos.y !== undefined && targetPos.z !== undefined) {
            this.targetPos = { x: targetPos.x, y: targetPos.y, z: targetPos.z };
        } else {
            this.targetPos = null;
        }
        this.lastTargetPos = null;
    }

    clearNavigationTarget() {
        this.setNavigationTarget(null);
    }

    clearNavigationState({ clearTarget = true, resetBlockedRetry = false } = {}) {
        if (clearTarget) {
            this.clearNavigationTarget();
        } else {
            this.lastTargetPos = null;
        }
        this.path = [];
        if (resetBlockedRetry) {
            this._blockedRetryCount = 0;
            this._blockedPauseAccumSec = 0;
            this._replanAttemptedThisBlock = false;
            this._wanderGlancePausedThisTrip = false;
        }
    }

    runWorkAction(actionType = this.action?.type, deltaTime = 0.1) {
        switch (actionType) {
            case 'BUILD_HOME':    this.buildHome();    return true;
            case 'CRAFT_TOOL':   this.craftTool();    return true;
            case 'COMBINE_ITEMS': this.combineItemsAction(); return true;
            case 'DESTROY_BLOCK': this.destroyBlock(deltaTime); return true;
            default: return false;
        }
    }

    // --- 現在のアクションを実行する ---
    performAction() {
        this.log('⚡ performAction called:', this.action?.type);
        if (!this.action || !this.action.type) {
            this.setIdleState();
            return;
        }
        switch (this.action.type) {
            case 'WANDER':
                // 徘徊状態に遷移
                this.state = 'moving';
                break;
            case 'SOCIALIZE':
                // 社交状態に遷移
                this.state = 'socializing';
                this.triggerMicroGesture('chat', 0.95 + Math.random() * 0.25, 1.0);
                // Per-character throttle (8s) — prevents greeting sound on every re-entry
                {
                    const _now = performance.now();
                    if (!this._lastSocialSoundAt || (_now - this._lastSocialSoundAt) > 8000) {
                        playSound('social');
                        this._lastSocialSoundAt = _now;
                    }
                }
                // パートナーも同時に社交状態にする
                const partner = this.action.target;
                if (partner && partner !== this) {
                    // パートナーの緊急ニーズをチェック
                    const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
                    const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
                    const partnerCritical = (partner.needs?.hunger <= (hungerEmergency + 2) || partner.needs?.energy <= (energyEmergency + 2));
                    if (partnerCritical) {
                        this.setIdleState({ clearAction: true, cooldown: 1.0 });
                        break;
                    }
                    // パートナーがdead/confused以外かつ緊急ニーズがなければsocializingにする
                    if (partner.state !== 'socializing' && partner.state !== 'dead' && partner.state !== 'confused') {
                        partner.setNextAction && partner.setNextAction('SOCIALIZE', this, this.gridPos);
                        partner.performAction && partner.performAction();
                    }
                }
                break;
            case 'COLLECT_FOOD':
                // 食料収集のため移動状態に遷移
                this.state = 'moving';
                break;
            case 'EAT':
                // 食事のため移動状態に遷移
                this.state = 'moving';
                break;
            case 'CHOP_WOOD':
                // 木材収集: 2ブロック以内なら即座に実行、それ以外は移動
                if (this.action.target) {
                    const dist = Math.abs(this.gridPos.x - this.action.target.x) +
                                Math.abs(this.gridPos.y - this.action.target.y) +
                                Math.abs(this.gridPos.z - this.action.target.z);
                    if (dist <= 2) {
                        this.log('⚡ CHOP_WOOD: Within range, starting work immediately');
                        this.state = 'working';
                    } else if (this.targetPos) {
                        this.log('⚡ CHOP_WOOD: Moving to target');
                        this.state = 'moving';
                    } else {
                        this.log('⚡ CHOP_WOOD: No path, starting work anyway');
                        this.state = 'working';
                    }
                } else {
                    this.log('⚡ CHOP_WOOD: No target, starting work anyway');
                    this.state = 'working';
                }
                break;
            case 'BUILD_HOME':
                // 家建設のため作業状態に遷移
                this.log('⚡ BUILD_HOME: Starting work immediately');
                this.state = 'working';
                break;
            case 'SEEK_SHELTER':
                // シェルター探索のため移動状態に遷移
                this.state = 'moving';
                break;
            case 'SEEK_SHELTER_TO_REST':
                // シェルターに移動し、そのまま休息へ入る
                this.state = 'moving';
                break;
            case 'REST':
                // 休息状態に遷移
                this.state = 'resting';
                this.triggerMicroGesture('settle', 0.8, 0.9);
                break;
            case 'CRAFT_TOOL':
                // 道具作成のため作業状態に遷移
                this.state = 'working';
                break;
            case 'COMBINE_ITEMS':
                this.state = 'working';
                break;
            case 'DESTROY_BLOCK':
                // ブロック破壊: targetPosが設定されていない場合は隣接しているので即座に実行
                if (this.targetPos) {
                    this.log('⚡ DESTROY_BLOCK: Moving to target');
                    this.state = 'moving';
                } else {
                    this.log('⚡ DESTROY_BLOCK: Adjacent target, starting work immediately');
                    this.state = 'working';
                }
                break;
            case 'MEETING':
                // 会議状態に遷移
                this.state = 'meeting';
                this.actionCooldown = 3.0; // 3秒間会議
                break;
            // 必要に応じて他のアクションタイプも追加
            default:
                this.log('Unknown action type:', this.action.type);
                this.setIdleState();
                break;
        }
    }

    // --- 目的地到着後の実際のアクション実行 ---
    executeAction() {
        this.log('⚡ executeAction called:', this.action?.type);
        // Release reservation for this target (if we reserved it)
        if (this.action && this.action.target) {
            const rt = this.action.target;
            const rkey = `${rt.x},${rt.y},${rt.z}`;
            if (typeof window !== 'undefined' && window.worldReservations) {
                const res = window.worldReservations.get(rkey);
                if (res && res.owner === this.id) {
                    window.worldReservations.delete(rkey);
                }
            }
        }
        if (!this.action || !this.action.type) {
            this.setIdleState();
            return;
        }

        this.log('Executing action:', this.action.type, this.action);

        switch (this.action.type) {
            case 'WANDER':
                // WANDER action is completed by reaching the destination
                this.setIdleState({ clearAction: true, cooldown: 0.5 });
                break;
            case 'SOCIALIZE':
                // Arrival-completion path: a partner far enough away to require walking
                // over lands here after the walk; delegate to performAction()'s SOCIALIZE
                // case (same transition used when the partner was already adjacent) rather
                // than duplicating the socializing-entry logic. Without this, arrival used
                // to fall through to the default case and silently drop the action.
                this.performAction();
                break;
            case 'COLLECT_FOOD':
                this.collectFood();
                break;
            case 'EAT':
                this.collectFood();
                break;
            case 'CHOP_WOOD':
                this.chopWood();
                break;
            case 'BUILD_HOME':
            case 'CRAFT_TOOL':
            case 'COMBINE_ITEMS':
            case 'DESTROY_BLOCK':
                this.runWorkAction(this.action.type);
                break;
            case 'SEEK_SHELTER':
                this.seekShelter();
                break;
            case 'SEEK_SHELTER_TO_REST':
                this.seekShelter();
                this.state = 'resting';
                break;
            case 'REST':
                this.state = 'resting';
                break;
            default:
                this.log('No execution handler for action:', this.action.type);
                this.setIdleState({ clearAction: true, cooldown: 0.5 });
                break;
        }
    }

    // --- 個別のアクション実行メソッド ---

    // Action icon display
    showActionIcon(iconText, duration = 2.0) {
        if (!this.actionIconDiv) return;
        const effectsEnabled = !(typeof window !== 'undefined' && window.showEffects === false);
        if (effectsEnabled) this.triggerScenePulse();
        if (typeof window !== 'undefined' && window.showBubbles === false) {
            this.actionIconDiv.style.opacity = 0;
            this.actionIconDiv.style.animation = '';
            return;
        }

        // Debounce rapid icon switches to avoid visual flicker.
        try {
            if (!this._lastActionIconTs) this._lastActionIconTs = 0;
            if (!this._lastActionIcon) this._lastActionIcon = null;
            const now = Date.now();
            const minIntervalMs = (typeof window !== 'undefined' && window.actionIconMinIntervalMs !== undefined) ? Number(window.actionIconMinIntervalMs) : 350;

            // If same icon being set too quickly, ignore to prevent flicker
            if (this._lastActionIcon === iconText && (now - this._lastActionIconTs) < minIntervalMs) {
                return;
            }

            // update last icon/time
            this._lastActionIcon = iconText;
            this._lastActionIconTs = now;
        } catch (e) { /* ignore */ }

        // Cancel any pending fade-out so we don't flicker or prematurely hide
        if (this._actionIconTimeout) {
            clearTimeout(this._actionIconTimeout);
            this._actionIconTimeout = null;
        }

        this.actionIconDiv.textContent = iconText;
        this.actionIconDiv.style.opacity = 1;
        this.actionIconDiv.style.transform = effectsEnabled ? 'scale(1.2)' : 'scale(1)';
        this.actionIconDiv.style.filter = effectsEnabled
            ? 'drop-shadow(2px 2px 4px rgba(0,0,0,0.3)) drop-shadow(0 0 8px rgba(255,255,255,0.45))'
            : 'none';

        // キャラクターの頭上に配置
        const screenPos = this.getScreenPosition();
        if (!screenPos) {
            this.actionIconDiv.style.opacity = 0;
            return;
        }
        this.actionIconDiv.style.left = (screenPos.x - 20) + 'px';
        this.actionIconDiv.style.top = (screenPos.y - 60) + 'px';

        // バウンスアニメーション: only re-run animation when enough time passed since last animation
        try {
            const animMinMs = (typeof window !== 'undefined' && window.actionIconAnimMinMs !== undefined) ? Number(window.actionIconAnimMinMs) : 300;
            if (!this._lastActionAnimTs) this._lastActionAnimTs = 0;
            if (effectsEnabled && (Date.now() - this._lastActionAnimTs) >= animMinMs) {
                this.actionIconDiv.style.animation = 'bounce 0.6s ease-out';
                this._lastActionAnimTs = Date.now();
            } else if (!effectsEnabled) {
                this.actionIconDiv.style.animation = '';
            }
        } catch (e) { this.actionIconDiv.style.animation = effectsEnabled ? 'bounce 0.6s ease-out' : ''; }

        // 指定時間後にフェードアウト
        this._actionIconTimeout = setTimeout(() => {
            if (this.actionIconDiv) {
                this.actionIconDiv.style.opacity = 0;
                this.actionIconDiv.style.transform = 'scale(0.8) translateY(-10px)';
                this.actionIconDiv.style.animation = '';
            }
            this._actionIconTimeout = null;
        }, duration * 1000);
    }

    // スクリーン座標を取得
    getScreenPosition() {
        // Pre-existing bug: this used to check window.camera/window.renderer, but nothing
        // in the codebase ever assigns those — they were always undefined, so every
        // screen-space effect (birth/death, and now grow) silently no-opped here. camera
        // and renderer are the real live bindings, set by world.js's setWorldObjects().
        if (!this.mesh || !camera || !renderer || this.mesh.visible === false) return null;
        return toScreenPosition(this.iconAnchor || this.mesh, camera, renderer.domElement);
    }

    resetVisualEffects() {
        try {
            this._shadowInstanceScale = 1.0; // reset instanced shadow pulse
            if (this.shadowMesh) {
                this.shadowMesh.scale.set(1, 1, 1);
                if (this.shadowMesh.material && this.shadowMesh.material.opacity !== undefined) {
                    this.shadowMesh.material.opacity = 0.18;
                }
            }
            if (this.mesh) {
                this.mesh.traverse(node => {
                    const materials = Array.isArray(node.material) ? node.material : [node.material];
                    materials.forEach(mat => {
                        if (!mat?.emissive || mat.userData?.__pulsePrevEmissive === undefined) return;
                        mat.emissive.setHex(mat.userData.__pulsePrevEmissive);
                        if ('emissiveIntensity' in mat && typeof mat.userData.__pulsePrevEmissiveIntensity === 'number') {
                            mat.emissiveIntensity = mat.userData.__pulsePrevEmissiveIntensity;
                        }
                        delete mat.userData.__pulsePrevEmissive;
                        delete mat.userData.__pulsePrevEmissiveIntensity;
                    });
                });
            }
        } catch (_) { /* ignore visual reset errors */ }
    }

    triggerScenePulse(durationMs = 260) {
        if (typeof window !== 'undefined' && window.showEffects === false) return;
        if (!this.mesh) return;
        const now = Date.now();
        if (this._lastScenePulseTs && (now - this._lastScenePulseTs) < 220) return;
        this._lastScenePulseTs = now;
        try {
            if (this._scenePulseTimeout) clearTimeout(this._scenePulseTimeout);
            this.mesh.traverse(node => {
                const materials = Array.isArray(node.material) ? node.material : [node.material];
                materials.forEach(mat => {
                    if (!mat?.emissive) return;
                    if (!mat.userData) mat.userData = {};
                    if (mat.userData.__pulsePrevEmissive === undefined) {
                        mat.userData.__pulsePrevEmissive = mat.emissive.getHex();
                        mat.userData.__pulsePrevEmissiveIntensity = ('emissiveIntensity' in mat) ? Number(mat.emissiveIntensity || 1) : 1;
                    }
                    mat.emissive.setHex(0xfbbf24);
                    if ('emissiveIntensity' in mat) mat.emissiveIntensity = Math.max(1.55, Number(mat.emissiveIntensity || 1));
                });
            });
            this._shadowInstanceScale = 1.32; // scale up instanced shadow too
            if (this.shadowMesh) {
                this.shadowMesh.scale.set(1.32, 1.32, 1.32);
                if (this.shadowMesh.material && this.shadowMesh.material.opacity !== undefined) {
                    this.shadowMesh.material.opacity = 0.36;
                }
            }
            this._scenePulseTimeout = setTimeout(() => {
                this.resetVisualEffects();
                this._scenePulseTimeout = null;
            }, durationMs);
        } catch (_) { /* ignore pulse errors */ }
    }

    triggerMicroGesture(type = 'glance', duration = 0.8, intensity = 1.0) {
        if (!this.body || !this.head) return;
        const now = Date.now();
        const minIntervalMs = 450; // Visual-only anti-flicker guard.
        if ((this._lastMicroGestureTs || 0) && (now - this._lastMicroGestureTs) < minIntervalMs) return;
        this._lastMicroGestureTs = now;
        this._microGesture = {
            type,
            timer: Math.max(0.2, Number(duration) || 0.8),
            duration: Math.max(0.2, Number(duration) || 0.8),
            intensity: Math.max(0.35, Math.min(1.5, Number(intensity) || 1)),
            side: Math.random() < 0.5 ? -1 : 1,
            seed: Math.random() * Math.PI * 2
        };
    }

    updateMicroGesture(deltaTime) {
        if (!this.body || !this.head) return null;
        if (!this._idleGestureTimer) this._idleGestureTimer = 2 + Math.random() * 4;

        if (this.state === 'idle' && !this.action && !this._microGesture) {
            this._idleGestureTimer -= deltaTime;
            if (this._idleGestureTimer <= 0) {
                // stretch (arms wide) is most visible from top-down; added alongside glance/settle
                const r = Math.random();
                const kind = r < 0.48 ? 'glance' : (r < 0.76 ? 'stretch' : 'settle');
                this.triggerMicroGesture(kind, 0.65 + Math.random() * 0.50, 0.8 + Math.random() * 0.30);
                this._idleGestureTimer = (this._idleGestureCooldown || 4.5) + Math.random() * 2.5;
            }
        } else if (this.state === 'socializing' && !this._microGesture) {
            // Occasional chat-gesture punctuation between otherwise-still conversation,
            // so a long chat doesn't read as frozen (see the calm socializing body pose).
            this._idleGestureTimer -= deltaTime;
            if (this._idleGestureTimer <= 0) {
                this.triggerMicroGesture('chat', 0.8 + Math.random() * 0.4, 0.75 + Math.random() * 0.30);
                this._idleGestureTimer = 2.5 + Math.random() * 2.5;
            }
        } else if (this.state !== 'idle') {
            this._idleGestureTimer = Math.max(this._idleGestureTimer || 0, 1.2);
        }

        const gesture = this._microGesture;
        if (!gesture) return null;

        gesture.timer -= deltaTime;
        const duration = Math.max(0.001, gesture.duration || 0.8);
        const progress = 1 - Math.max(0, gesture.timer) / duration;
        const env = Math.sin(progress * Math.PI);
        const intensity = gesture.intensity || 1;
        const pose = {
            bodyLift: 0,
            headX: 0,
            headZ: 0,
            armX: 0,
            armY: 0,
            lean: 0,
            scaleY: 1
        };

        switch (gesture.type) {
            case 'celebrate':
                // Raised-arms victory pose — armY spread is visible from top-down view
                pose.bodyLift = Math.sin(progress * Math.PI) * 0.08 * intensity;
                pose.headX = -0.20 * env * intensity;
                pose.armX = 0.72 * env * intensity;  // both arms forward/up strongly
                pose.armY = 0.60 * env * intensity;  // arms spread wide — legible from above
                pose.lean = gesture.side * Math.sin(progress * Math.PI * 2) * 0.08 * intensity;
                pose.scaleY = 1 + 0.06 * env * intensity;
                break;
            case 'savor':
                // Eating: both arms reach out and lift toward mouth — clearly readable from top
                pose.bodyLift = Math.sin(progress * Math.PI) * 0.05 * intensity;
                pose.headX = -0.18 * env * intensity;  // head tilts back with enjoyment
                pose.headZ = gesture.side * 0.10 * env * intensity;
                pose.armX = 0.50 * env * intensity;   // arms reach forward
                pose.armY = 0.55 * env * intensity;   // arms spread out — visible from above
                pose.scaleY = 1 + 0.04 * env * intensity;
                break;
            case 'chat':
                // Talking gesture: arms wave expressively, alternating sides
                pose.bodyLift = 0.022 * env * intensity;
                pose.headX = Math.sin((progress * Math.PI * 3) + gesture.seed) * 0.08 * intensity;
                pose.headZ = gesture.side * 0.08 * env * intensity;
                pose.armX = Math.sin((progress * Math.PI * 2) + gesture.seed) * 0.35 * intensity;
                pose.armY = 0.50 * env * intensity;   // arms open wide when talking
                break;
            case 'settle':
                pose.bodyLift = -0.014 * env * intensity;
                pose.headX = 0.10 * env * intensity;
                pose.lean = gesture.side * 0.06 * env * intensity;
                pose.scaleY = 1 - 0.03 * env * intensity;
                break;
            case 'stretch':
                // Idle stretch: arms spread wide — the most visible gesture from top-down
                pose.bodyLift = 0.05 * env * intensity;
                pose.headX = -0.14 * env * intensity;  // head tilts back in stretch
                pose.armX = -0.18 * env * intensity;   // arms slightly back
                pose.armY = 1.10 * env * intensity;    // arms fully open — clearly legible from above
                pose.scaleY = 1 + 0.04 * env * intensity;
                break;
            case 'glance':
            default:
                pose.headX = -0.05 * env * intensity;
                pose.headZ = gesture.side * 0.14 * env * intensity;
                pose.armX = 0.08 * env * intensity;
                pose.lean = gesture.side * 0.04 * env * intensity;
                break;
        }

        if (gesture.timer <= 0) this._microGesture = null;
        return pose;
    }

    // アイテム種類に応じてcarriedItemMeshのマテリアルを変更
    updateCarriedItemAppearance(itemType) {
        if (!this.carriedItemMesh) return;

        if (isGeneratedItem(itemType)) {
            const rec = generatedItems.get(itemType);
            const color = rec ? rec.color : 0x8B4513;
            if (this.carriedItemMesh.material?.dispose) this.carriedItemMesh.material.dispose();
            this.carriedItemMesh.material = simIO().createMaterial({ color });
            return;
        }

        let color = 0x8B4513;
        switch (itemType) {
            case 'FRUIT_ITEM':
                color = 0xFF6B35;
                break;
            case 'WOOD_LOG':
                color = 0x8B4513;
                break;
            case 'STONE_TOOL':
                color = 0x696969;
                break;
            case 'CURIO_ITEM':
                color = 0x2b1b3d;
                break;
            default:
                color = 0x8B4513;
                break;
        }

        if (this.carriedItemMesh.material?.dispose) {
            this.carriedItemMesh.material.dispose();
        }
        this.carriedItemMesh.material = simIO().createMaterial({ color });
    }

    collectFood() {
        if (!this.action.target) {
            this.log('COLLECT_FOOD: No target specified');
            this.state = 'idle';
            this.action = null;
            return;
        }

        const { x, y, z } = this.action.target;
        const key = `${x},${y},${z}`;
        const blockId = worldData.get(key);

        if (blockId) {
            const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
            if (blockType && blockType.isEdible) {
                // 収集アニメーション
                this.showActionIcon('🍎', 1.0);

                // 食料ブロックを回収
                // Use reservation-based remove to avoid races
                this.reserveAndRemoveBlock(x, y, z);

                // インベントリに追加
                this.inventory[0] = 'FRUIT_ITEM';
                this.updateCarriedItemAppearance('FRUIT_ITEM'); // オレンジ色に変更
                this.carriedItemMesh.visible = true;

                this.log('Successfully collected food', { x, y, z });

                // Restore hunger synchronously so headless (no setTimeout) and browser both work.
                this.inventory[0] = null;
                this.carriedItemMesh.visible = false;
                const inDanger = this.needs.hunger <= 15 || this.needs.energy <= 15;
                const _hungerGain = blockType.foodValue + Math.random() * 20;
                const _hungerBefore = this.needs.hunger;
                this.needs.hunger = Math.min(100, _hungerBefore + _hungerGain);
                // Overflow above 80 converts to body fat (cap: fatReserveCap)
                const fatOverflowConversionRate = (typeof window !== 'undefined' && window.fatOverflowConversionRate !== undefined) ? Number(window.fatOverflowConversionRate) : 0.40;
                const fatReserveCap = (typeof window !== 'undefined' && window.fatReserveCap !== undefined) ? Number(window.fatReserveCap) : 50;
                const _eatOverflow = (_hungerBefore + _hungerGain) - 80;
                if (_eatOverflow > 0) {
                    this.fatReserve = Math.min(fatReserveCap, (this.fatReserve || 0) + _eatOverflow * fatOverflowConversionRate);
                }
                this.learn && this.learn({ type: 'ATE_FOOD', inDanger });
                this._tryEmergeFarmland(this.gridPos);
                if (this._knownFoodSpots) this._knownFoodSpots.set(key, Date.now());
                this.eatCount = (this.eatCount || 0) + 1;
                if (this._foodSeekStartedAt != null) {
                    const elapsed = Math.max(0, worldTime - this._foodSeekStartedAt);
                    this._foodTripCount = (this._foodTripCount || 0) + 1;
                    this._foodTripTimeSum = (this._foodTripTimeSum || 0) + elapsed;
                    this._foodSeekStartedAt = null;
                }
                playSound('eat');
                this.triggerMicroGesture('savor', 0.9, inDanger ? 1.1 : 0.95);
                this.log(`Meal complete! eatCount=${this.eatCount}, hunger=${this.needs.hunger.toFixed(1)}`);

                // After eating, drift back toward home if not in danger — creates "eating at home" feel.
                // Only trigger when not starving (inDanger) so survival-mode food-grabbing is unchanged.
                if (!inDanger && this.homePosition) {
                    const homeDist = Math.abs(this.gridPos.x - this.homePosition.x)
                        + Math.abs(this.gridPos.y - this.homePosition.y)
                        + Math.abs(this.gridPos.z - this.homePosition.z);
                    if (homeDist > 4) {
                        // Queue a home-return wander so char strolls back before next decision
                        this._postMealHomeReturn = true;
                    }
                }

                // Visual-only animations (no-op in headless where setTimeout is disabled)
                setTimeout(() => {
                    this.showActionIcon('😋', 1.5);
                    if (this.needs.hunger > 80) {
                        setTimeout(() => this.showActionIcon('😊', 1.0), 1000);
                    }
                }, 200);
            } else {
                this.log('COLLECT_FOOD: Target is not edible', { blockId, blockType });
            }
        } else {
            this.log('COLLECT_FOOD: Target block not found', { x, y, z });
        }

        this.state = 'idle';
        this.action = null;
        this.actionCooldown = 1.0;
    }

    chopWood() {
        this.log('⚡ CHOP_WOOD execution started', this.action);
        if (!this.action.target) {
            this.log('CHOP_WOOD: No target specified');
            this.state = 'idle';
            this.action = null;
            return;
        }

        // 段階的な伐採アニメーション
        if (!this._choppingProgress) {
            this._choppingProgress = 0;
            this._choppingStage = 0;
            // W1: snapshot pre-labor habits before heavy-labor CHOP_WOOD/BUILD_HOME
            // energy drain spikes adapt.rest via ENERGY_STRESS.
            if (!this.homePosition && this.adaptiveTendencies) {
                const _eEm = (typeof window !== 'undefined' && Number.isFinite(Number(window.energyEmergencyThreshold)))
                    ? Number(window.energyEmergencyThreshold) : 32;
                const _stale = !this._preBuildHabits || (worldTime - (this._preBuildHabitsAt || 0)) > 25;
                if (_stale && (this.needs?.energy ?? 100) > _eEm + 10) {
                    this._preBuildHabits = { ...this.adaptiveTendencies };
                    this._preBuildHabitsAt = worldTime;
                }
            }
        }

        const { x, y, z } = this.action.target;
        const key = `${x},${y},${z}`;
        const blockId = worldData.get(key);

        // 範囲内チェック（2ブロック以内なら伐採可能）
        const dist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
        if (dist > 2) {
            this.log('CHOP_WOOD: Target too far, distance:', dist);
            this.state = 'idle';
            this.action = null;
            this.actionCooldown = 1.0;
            return;
        }

        if (blockId) {
            const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
            // 木ブロックまたは葉ブロックから木材を取得可能
            if (blockType && (blockType.name === 'Wood' || blockType.name === 'Leaf')) {
                const _wsChop = getWorkshopEfficiencyBonus(this.gridPos.x, this.gridPos.z);
                this._choppingProgress += 1 + _wsChop.bonus;

                // 段階的なアイコン表示（ブロックタイプに応じて変更）
                let stages;
                if (blockType.name === 'Leaf') {
                    stages = ['✂️', '🍃', '🍃💥', '🪵']; // 葉の場合
                } else {
                    stages = ['🪓', '⛏️', '🌲💥', '🪵']; // 木の幹の場合
                }
                const currentStage = Math.floor(this._choppingProgress / 2) % stages.length;
                if (currentStage !== this._choppingStage) {
                    this.showActionIcon(stages[currentStage], 0.8);
                    this._choppingStage = currentStage;
                }

            // 完了判定（7→10に変更でさらに時間をかける）
            if (this._choppingProgress >= 10) {
                // Use reservation-based remove to avoid races
                this.reserveAndRemoveBlock(x, y, z);

                // 1個の木材を取得（さらに控えめに調整）
                let woodAdded = 0;
                for (let i = 0; i < this.inventory.length && woodAdded < 1; i++) {
                    if (this.inventory[i] === null) {
                        this.inventory[i] = 'WOOD_LOG';
                        woodAdded++;
                    }
                }                    // carriedItemMeshを最初の非nullアイテムで更新
                    const firstItem = this.inventory.find(item => item !== null);
                    if (firstItem) {
                        this.updateCarriedItemAppearance(firstItem);
                        this.carriedItemMesh.visible = true;
                    }

                    // 完了アイコンをブロックタイプに応じて変更
                    if (blockType.name === 'Leaf') {
                        this.showActionIcon('✅🍃🪵', 3.0); // 葉から木材1個取得
                    } else {
                        this.showActionIcon('✅🪵', 3.0); // 木から木材1個取得
                    }
                    this.log(`Successfully chopped ${blockType.name} - got ${woodAdded} logs`, { x, y, z });
                    if (_wsChop.workshop) recordWorkshopUse(_wsChop.workshop);
                    this._tryEmergeWorkshop(this.gridPos);

                    this._choppingProgress = 0;
                    this._choppingStage = 0;
                    this.state = 'idle';
                    this.action = null;
                    this.actionCooldown = 5.0; // クールダウンをさらに長く（3→5秒）
                }
                return;
            }
        }

        this.state = 'idle';
        this.action = null;
        this.actionCooldown = 1.0;
    }

    destroyBlock(deltaTime = 0.1) {
        this.log('⚡ DESTROY_BLOCK execution started', this.action);
        if (!this.action.target) {
            this.log('DESTROY_BLOCK: No target specified');
            this.state = 'idle';
            this.action = null;
            return;
        }

        // 段階的な採掘アニメーション
        if (!this._diggingProgress) {
            this._diggingProgress = 0;
            this._diggingStage = 0;
            this.log('DESTROY_BLOCK: digging started');
        }

        const { x, y, z } = this.action.target;
        const key = `${x},${y},${z}`;
        const blockId = worldData.get(key);

        if (blockId) {
            const _prevDigProgress = this._diggingProgress;
            // Time-based, not frame-count-based: this is called once per rendered frame
            // while working, so a flat "+= 1" completed digging in ~18 frames (a few hundred
            // ms) regardless of framerate — the block vanished before the arm-swing animation
            // had time to read. 10 units/sec paces the full dig to ~1.8s.
            this._diggingProgress += Math.max(0.001, deltaTime) * 10;
            // Keep dig animation alive for ~0.5 s after each tick regardless of state
            this._digAnimTimer = 0.5;
            this._digAnimTarget = { x, y, z }; // store so updateAnimations can compute direction
            // Play only at the start of a new dig and at the halfway point — not every tick.
            // Per-character cooldown (2s) prevents 32-char global spam that bypasses global throttle.
            const _digNow = performance.now();
            const _crossedStart = _prevDigProgress < 1 && this._diggingProgress >= 1;
            const _crossedMid = _prevDigProgress < 9 && this._diggingProgress >= 9;
            if ((_crossedStart || _crossedMid)
                && (!this._lastDigSoundAt || _digNow - this._lastDigSoundAt > 2000)) {
                playSound('dig');
                this._lastDigSoundAt = _digNow;
            }

            // 段階的なアイコン表示とエフェクト
            const stages = ['⛏️', '💪⛏️', '💥⛏️', '🔥⛏️', '✨💎'];
            const currentStage = Math.floor(this._diggingProgress / 4) % stages.length;
            if (currentStage !== this._diggingStage) {
                this.showActionIcon(stages[currentStage], 0.6);
                this._diggingStage = currentStage;
                this.log(`Dig progress: ${this._diggingProgress}/18 [stage ${currentStage}]`);
            }

            // 完了判定
            if (this._diggingProgress >= 18) {
                const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);

                // Use reservation-based remove to avoid races
                this.reserveAndRemoveBlock(x, y, z);
                this.digCount = (this.digCount || 0) + 1;
                this.log(`Dig complete! digCount=${this.digCount}`);

                // 破壊したブロックからアイテムを取得
                if (blockType) {
                    if (blockType.name.includes('Fruit') || blockType.name === 'FRUIT') {
                        this.inventory[0] = 'FRUIT_ITEM';
                        this.updateCarriedItemAppearance('FRUIT_ITEM');
                        this.carriedItemMesh.visible = true;
                        this.showActionIcon('✅⛏️', 1.5);
                        this.log(`✅ Fruit item acquired! inventory=[${this.inventory[0]}] hunger=${this.needs.hunger.toFixed(1)}`);
                    } else if (blockType.name.includes('Curio')) {
                        // Unlike FRUIT above, don't overwrite slot 0 — a curio
                        // exists to coexist with whatever else is already held,
                        // not replace it.
                        const emptyIndex = this.inventory.findIndex(item => item === null);
                        if (emptyIndex !== -1) {
                            this.inventory[emptyIndex] = 'CURIO_ITEM';
                            this.updateCarriedItemAppearance('CURIO_ITEM');
                            this.carriedItemMesh.visible = true;
                        }
                        this.showActionIcon('🔮✨', 2.0);
                        this.log('Curio acquired!');
                        this._curioCommitUntil = 0;
                    } else if (blockType.name.includes('Stone')) {
                        this.showActionIcon('🗿💥', 2.0);
                        this.log('Destroyed stone block');
                    } else if (blockType.name.includes('Dirt')) {
                        this.showActionIcon('🟫💨', 1.5);
                        this.log('Destroyed dirt block');
                    } else {
                        this.showActionIcon('✅⛏️', 1.5);
                        this.log('Destroyed unknown block:', blockType.name);
                    }
                } else {
                    this.showActionIcon('✅⛏️', 1.5);
                }

                this.log('Successfully destroyed block', { x, y, z });

        // 地下シェルター建設チェック
        if (this._diggingShelter && this._shelterLocation) {
            const shelterKey = `${this._shelterLocation.x},${this._shelterLocation.y},${this._shelterLocation.z}`;
            const targetKey = `${x},${y},${z}`;
            if (shelterKey === targetKey) {
                // 地下シェルター完成（共通化メソッド呼び出し）
                this.completeHomeBuild('underground', this._shelterLocation);
            }
        }

        // 石の家建設チェック
        if (this._buildingStoneHome && this._stoneHomeLocation) {
            const stoneKey = `${this._stoneHomeLocation.x},${this._stoneHomeLocation.y},${this._stoneHomeLocation.z}`;
            const targetKey = `${x},${y},${z}`;
            if (stoneKey === targetKey) {
                // 石の家完成（共通化メソッド呼び出し）
                this.completeHomeBuild('stone', this._stoneHomeLocation);
            }
        }

                this._diggingProgress = 0;
                this._diggingStage = 0;
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 1.0;
            }
            return;
        }

        this.log('DESTROY_BLOCK: target block not found');
        this.state = 'idle';
        this.action = null;
        this.actionCooldown = 1.0;
    }

    craftTool() {
        // 段階的な道具作成アニメーション
        if (!this._craftingProgress) {
            this._craftingProgress = 0;
            this._craftingStage = 0;
            this.log('CRAFT_TOOL: crafting started');
        }

        // 材料チェック: 木材と石が必要
        const hasWood = this.inventory.some(item => item === 'WOOD_LOG');
        const hasStone = this.hasStoneNearby();

        if (!hasWood) {
            this.log('CRAFT_TOOL: Need wood log to craft tool');
            this.state = 'idle';
            this.action = null;
            this.actionCooldown = 1.0;
            return;
        }

        if (!hasStone) {
            this.log('CRAFT_TOOL: Need stone nearby to craft tool');
            // 石を探しに行く
            const stonePos = this.findClosestStone();
            if (stonePos) {
                this.setNextAction('CHOP_WOOD', stonePos, stonePos); // CHOP_WOODを流用して石を取りに行く
                return;
            }
            this.state = 'idle';
            this.action = null;
            this.actionCooldown = 1.0;
            return;
        }

        // 段階的な制作プロセス
        const _wsCraft = getWorkshopEfficiencyBonus(this.gridPos.x, this.gridPos.z);
        this._craftingProgress += 1 + _wsCraft.bonus;

        const stages = ['🔨', '🪚', '⚒️', '🛠️', '✨🔧'];
        const currentStage = Math.floor(this._craftingProgress / 4) % stages.length;

        if (currentStage !== this._craftingStage) {
            this.showActionIcon(stages[currentStage], 1.0);
            this._craftingStage = currentStage;
            this.log(`Crafting progress: ${this._craftingProgress}/20 [stage ${currentStage}]`);
        }

        // 完了判定（35→20に短縮で道具作成を高速化）
        if (this._craftingProgress >= 20) {
            // 材料を消費して道具作成
            // 木材を消費
            const woodIndex = this.inventory.findIndex(item => item === 'WOOD_LOG');
            if (woodIndex !== -1) {
                this.inventory[woodIndex] = 'STONE_TOOL';
                this.log('Consumed wood to craft tool');
            } else {
                // 空きスロットに道具を作成
                const emptyIndex = this.inventory.findIndex(item => item === null);
                if (emptyIndex !== -1) {
                    this.inventory[emptyIndex] = 'STONE_TOOL';
                }
            }

            this.updateCarriedItemAppearance('STONE_TOOL'); // グレーに変更
            this.carriedItemMesh.visible = true;
            this.showActionIcon('🎉⚒️', 2.5);
            this.log('Tool crafting complete!', 'STONE_TOOL');
            if (_wsCraft.workshop) recordWorkshopUse(_wsCraft.workshop);
            this._tryEmergeWorkshop(this.gridPos);

            this._craftingProgress = 0;
            this._craftingStage = 0;
            this.state = 'idle';
            this.action = null;
            this.actionCooldown = 3.0; // 作成時間を長くする
        }
    }

    // Spare-time "combine two held items into something new" hobby action —
    // see sim-core/item-genesis.js for the blend/naming logic. Modeled on
    // craftTool() above: same progress-counter-with-stage-icons shape.
    combineItemsAction() {
        if (!this._combiningProgress) {
            this._combiningProgress = 0;
            this._combiningStage = 0;
            // Depth cap: items already at MAX_CREATION_DEPTH keep their name/
            // appearance legible instead of drifting into noise forever, so
            // they're excluded as further combine inputs (still usable/kept
            // in inventory, just terminal).
            const occupied = [];
            for (let i = 0; i < this.inventory.length; i++) {
                const v = this.inventory[i];
                if (v !== null && getItemDepth(v) < MAX_CREATION_DEPTH) occupied.push(i);
            }
            if (occupied.length < 2) {
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 1.0;
                return;
            }
            occupied.sort(() => Math.random() - 0.5);
            this._combiningSlots = [occupied[0], occupied[1]];
            this.log('COMBINE_ITEMS: combining started');
        }

        this._combiningProgress += 1;
        const stages = ['🧪', '⚗️', '🔀', '💫', '✨❓'];
        const currentStage = Math.floor(this._combiningProgress / 3) % stages.length;
        if (currentStage !== this._combiningStage) {
            this.showActionIcon(stages[currentStage], 1.0);
            this._combiningStage = currentStage;
        }

        if (this._combiningProgress >= 15) {
            const [ia, ib] = this._combiningSlots;
            const idA = this.inventory[ia], idB = this.inventory[ib];
            if (!idA || !idB) {
                this._combiningProgress = 0;
                this._combiningStage = 0;
                this._combiningSlots = null;
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 1.0;
                return;
            }
            const vecA = getItemVector(idA), vecB = getItemVector(idB);
            const depth = Math.max(getItemDepth(idA), getItemDepth(idB)) + 1;
            const newId = registerGeneratedItem(combineItemVectors(vecA, vecB, depth), depth, [idA, idB]);
            this.inventory[ia] = newId;
            this.inventory[ib] = null;
            const rec = generatedItems.get(newId);

            this.updateCarriedItemAppearance(newId);
            this.carriedItemMesh.visible = true;
            this.showActionIcon(rec.icon, 2.5);
            this.log('Combine complete!', newId, rec.name);
            if (typeof window !== 'undefined' && typeof window.logChronicleEvent === 'function') {
                // Plain facts only — real parent names, no invented narration. A name the
                // observer noticed earlier reappearing here is the whole point; inventing
                // mood/backstory on top would assert feelings the simulation never computed.
                const nameA = getItemDisplayName(idA);
                const nameB = getItemDisplayName(idB);
                window.logChronicleEvent(rec.icon, `#${this.id} combined ${nameA} and ${nameB} into a ${rec.name} (gen ${depth})`, 'creation');
            }

            this._combiningProgress = 0;
            this._combiningStage = 0;
            this._combiningSlots = null;
            this.state = 'idle';
            this.action = null;
            this.actionCooldown = 3.0;
        }
    }

    buildHome() {
        // 段階的な建築アニメーション
        if (!this._buildingProgress) {
            this._buildingProgress = 0;
            this._buildingStage = 0;
            if (this.adaptiveTendencies) {
                const _eEm = (typeof window !== 'undefined' && Number.isFinite(Number(window.energyEmergencyThreshold)))
                    ? Number(window.energyEmergencyThreshold) : 32;
                const _stale = !this._preBuildHabits || (worldTime - (this._preBuildHabitsAt || 0)) > 25;
                if (_stale && (this.needs?.energy ?? 100) > _eEm + 10) {
                    this._preBuildHabits = { ...this.adaptiveTendencies };
                    this._preBuildHabitsAt = worldTime;
                }
            }
            this.log('BUILD_HOME: construction started');
        }

        // 家建設の処理 - 木材の在庫数をチェック
        const woodCount = this.inventory.filter(item => item === 'WOOD_LOG').length;

        if (woodCount > 0) {
            // より慎重な建築進行（+1, boosted modestly near a Craft Workshop）
            const _wsBuild = getWorkshopEfficiencyBonus(this.gridPos.x, this.gridPos.z);
            this._buildingProgress += 1 + _wsBuild.bonus;

            // 段階的な建築アイコン表示
            const stages = ['🔨', '🏗️', '🧱', '🏠', '✨🏡'];
            const currentStage = Math.floor(this._buildingProgress / 3) % stages.length;

            if (currentStage !== this._buildingStage) {
                this.showActionIcon(stages[currentStage], 1.0);
                this._buildingStage = currentStage;
                this.log(`Build progress: ${this._buildingProgress}/15 [stage ${currentStage}] wood: ${woodCount}`);
            }

            // 15進捗で木材を1つ消費（木材1個で家完成）
            if (this._buildingProgress >= 15 && woodCount > 0) {
                // 木材を1つ削除
                const woodIndex = this.inventory.findIndex(item => item === 'WOOD_LOG');
                if (woodIndex !== -1) {
                    this.inventory[woodIndex] = null;
                    this.log(`Used 1 wood (remaining: ${woodCount - 1})`);

                    // インベントリの表示を更新（10スロット対応）
                    const nextItem = this.inventory.find(item => item !== null);
                    if (nextItem) {
                        this.updateCarriedItemAppearance(nextItem);
                        this.carriedItemMesh.visible = true;
                    } else {
                        this.carriedItemMesh.visible = false;
                    }
                }
            }

            // 完了判定（必要進捗を15に変更、より長い建設時間）
            if (this._buildingProgress >= 15) {
                // 建設アイコンを表示
                this.showActionIcon('🏠', 3.0);

                // 残りの木材を全部消費
                for (let i = 0; i < this.inventory.length; i++) {
                    if (this.inventory[i] === 'WOOD_LOG') {
                        this.inventory[i] = null;
                    }
                }
                // インベントリに何か残っていれば表示、なければ非表示
                const remainingItem = this.inventory.find(item => item !== null);
                if (remainingItem) {
                    this.updateCarriedItemAppearance(remainingItem);
                    this.carriedItemMesh.visible = true;
                } else {
                    this.carriedItemMesh.visible = false;
                }

                // 共通化メソッドで家完成処理
                if (_wsBuild.workshop) recordWorkshopUse(_wsBuild.workshop);
                const bedPos = { ...this.gridPos };
                this.completeHomeBuild('wood', bedPos);

                // ベッドを設置したら1マス隣に移動（壁を避ける）
                const directions = [
                    {dx: 1, dz: 0}, {dx: -1, dz: 0},
                    {dx: 0, dz: 1}, {dx: 0, dz: -1},
                    {dx: 2, dz: 0}, {dx: -2, dz: 0},
                    {dx: 0, dz: 2}, {dx: 0, dz: -2}
                ];
                for (const dir of directions) {
                    const newX = this.gridPos.x + dir.dx;
                    const newZ = this.gridPos.z + dir.dz;
                    const newY = this.gridPos.y;
                    const key = `${newX},${newY},${newZ}`;
                    const below = `${newX},${newY-1},${newZ}`;

                    // 移動先が空いていて足場があるかチェック
                    if (!worldData.has(key) && worldData.has(below)) {
                        this.gridPos = { x: newX, y: newY, z: newZ };
                        this.updateWorldPosFromGrid();
                        break;
                    }
                }

                this._buildingProgress = 0;
                this._buildingStage = 0;
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 4.0; // post-build rest; kept short so hunger emergency can fire promptly
            }
            return;
        }

        this.log('BUILD_HOME: no wood available');
        this.state = 'idle';
        this.action = null;
        this.actionCooldown = 3.0;
    }

    seekShelter() {
        // シェルター到達時の処理
        this.log('Reached shelter');
        this.state = 'resting';
        this.triggerMicroGesture('settle', 0.85, 0.9);
        this.action = null;
    }

    setNextAction(type, target = null, moveTo = null, item = null) {
        // Record timestamp for important actions
        if (['BUILD_HOME', 'CHOP_WOOD', 'DESTROY_BLOCK'].includes(type)) {
            this._lastActionTime = Date.now();
            this._lastImportantActionTime = this._lastActionTime;
            this.log(`⚡ Setting important action: ${type} (protected for 1 second)`);
        }
        // Write-only telemetry: mark start of a food-seeking trip in sim-seconds (worldTime).
        if (type === 'COLLECT_FOOD') {
            if (this._foodSeekStartedAt == null) this._foodSeekStartedAt = worldTime;
        } else if (type !== 'EAT') {
            if (this._foodSeekStartedAt != null) {
                this._foodTripAbandonedCount = (this._foodTripAbandonedCount || 0) + 1;
                this._foodSeekStartedAt = null;
            }
        }

        // 行動履歴を記録
        if (!this.actionHistory) this.actionHistory = [];
        this.actionHistory.push(type);
        if (this.actionHistory.length > 20) this.actionHistory.shift();

        // Prefer bounded-rational movement: bias wandering toward higher-opportunity districts,
        // but keep each actual step local and reachable so behavior stays legible.
        if (type === 'WANDER' && !moveTo) {
            const districtIntent = pickDistrictMoveTargetForCharacter(this);
            const socialAnchor = this.getPreferredSupportTarget ? this.getPreferredSupportTarget() : null;
            const { nearbyRadius } = this.getSupportModelParams();
            const candidateRange = districtIntent ? 4 : (socialAnchor ? Math.max(2, nearbyRadius) : 2);
            const candidates = this._getReachableGridCandidates(candidateRange, true, districtIntent ? 18 : (socialAnchor ? 14 : 10));
            if (candidates.length > 0) {
                let selectedMoveTo = candidates[Math.floor(Math.random() * candidates.length)];
                if (districtIntent?.targetPos || socialAnchor?.targetPos) {
                    const ranked = candidates
                        .map(candidate => {
                            let score = Math.random() * 1.35;
                            if (districtIntent?.targetPos) {
                                score +=
                                    Math.abs(candidate.x - districtIntent.targetPos.x) +
                                    Math.abs(candidate.y - districtIntent.targetPos.y) +
                                    Math.abs(candidate.z - districtIntent.targetPos.z);
                            }
                            if (socialAnchor?.targetPos) {
                                const pullWeight = Math.max(0.2, 1 - Number(socialAnchor.pullStrength || 0));
                                score += (
                                    Math.abs(candidate.x - socialAnchor.targetPos.x) +
                                    Math.abs(candidate.y - socialAnchor.targetPos.y) +
                                    Math.abs(candidate.z - socialAnchor.targetPos.z)
                                ) * pullWeight;
                            }
                            return { candidate, score };
                        })
                        .sort((a, b) => a.score - b.score);
                    const pool = ranked.slice(0, Math.min(socialAnchor ? 6 : 4, ranked.length));
                    selectedMoveTo = (pool[Math.floor(Math.random() * pool.length)] || ranked[0]).candidate;
                    if (districtIntent) {
                        this._lastDistrictChoice = {
                            districtIndex: districtIntent.districtIndex,
                            utility: Number(districtIntent.utility || 0),
                            commitment: Number(districtIntent.commitment || 0),
                            at: Date.now()
                        };
                    }
                }
                // Danger memory: avoid tiles near known conflict/death sites (TTL 180s)
                if (this._dangerMemory && this._dangerMemory.size > 0) {
                    const _now = Date.now();
                    const _danger = Array.from(this._dangerMemory.entries())
                        .filter(([, ts]) => _now - ts < 180000)
                        .map(([key]) => { const [dx, dz] = key.split(',').map(Number); return { x: dx, z: dz }; });
                    if (_danger.length > 0) {
                        const _isNearDanger = (pos) => _danger.some(d =>
                            Math.abs(pos.x - d.x) + Math.abs(pos.z - d.z) <= 3
                        );
                        // Try to find a non-dangerous candidate first
                        const _safeCandidates = candidates.filter(c => !_isNearDanger(c));
                        if (_safeCandidates.length > 0 && _isNearDanger(selectedMoveTo)) {
                            selectedMoveTo = _safeCandidates[Math.floor(Math.random() * _safeCandidates.length)];
                        }
                    }
                }
                this.action = { type, target, item };
                this.setNavigationTarget(selectedMoveTo);
                this.state = 'moving';
                return;
            }
            // Fall through if there are no reachable candidates.
        }

        // Reservation and failed-target avoidance: if the target is a grid position, check reservations and failure counts
        if (target && target.x !== undefined && target.y !== undefined && target.z !== undefined) {
            const tkey = `${target.x},${target.y},${target.z}`;
            Character.releaseReservationsByOwner(this.id, [tkey, this._reservedSidestepKey].filter(Boolean));
            const isFoodAction = type === 'COLLECT_FOOD' || type === 'EAT';
            const rememberBusyFood = (ttlMs = null) => {
                if (!isFoodAction || typeof this.rememberBusyFoodTarget !== 'function') return;
                this.rememberBusyFoodTarget(target, ttlMs);
            };
            const retargetFood = () => {
                if (!isFoodAction) return false;
                rememberBusyFood(1800);
                if (!this._failedFoodTargets) this._failedFoodTargets = new Map();
                this._failedFoodTargets.set(tkey, Date.now());
                const altFood = this.findClosestFood ? this.findClosestFood() : null;
                if (!altFood) return false;
                const altKey = `${altFood.x},${altFood.y},${altFood.z}`;
                if (altKey === tkey) return false;
                const altSpot = altFood.approachSpot || (this.findAdjacentSpot ? this.findAdjacentSpot(altFood) : null);
                if (!altSpot) return false;
                this.log('Food target busy, retargeting to alternate fruit', { from: tkey, to: altKey });
                this.setNextAction(type, altFood, altSpot, item);
                return true;
            };
            const deferFoodRetry = () => {
                if (!isFoodAction) return false;
                rememberBusyFood(1200);
                this.log('Food target temporarily unavailable, retrying shortly', { target: tkey });
                this.clearNavigationState();
                this.action = null;
                this.state = 'idle';
                this.actionCooldown = 0.15 + Math.random() * 0.2;
                return true;
            };

            // If this target is known to have repeated failures, skip it
            // Check temporary blacklist first
            if (Character.isBlacklisted(tkey)) {
                this.log('Skipping blacklisted target:', tkey);
                if (retargetFood()) return;
                if (deferFoodRetry()) return;
                this.setNextAction('WANDER');
                return;
            }
            const failCount = Character.getFailedCount(tkey) || 0;
            if (failCount >= 3) {
                this.log('Skipping frequently failing target:', tkey, 'failCount=', failCount);
                if (retargetFood()) return;
                if (deferFoodRetry()) return;
                // Fallback to wander
                this.setNextAction('WANDER');
                return;
            }

            // Use reservation utility which performs TTL cleanup
            const existing = Character.getReservation(tkey);
            if (existing && existing.owner !== this.id) {
                this.log('Target reserved by another:', tkey);
                if (retargetFood()) return;
                if (deferFoodRetry()) return;
                this.setNextAction('WANDER');
                return;
            }

            // Try to reserve; if reservation fails (race), fallback
            const reserved = Character.reserveTarget(tkey, this.id, 3000);
            if (!reserved) {
                this.log('Failed to reserve target (race):', tkey);
                if (retargetFood()) return;
                if (deferFoodRetry()) return;
                this.setNextAction('WANDER');
                return;
            }
        }

        this.action = { type, target, item };
        if (moveTo && type !== 'SOCIALIZE') {
            this.setNavigationTarget(moveTo);
            this.state = 'moving';
        } else if (type === 'SOCIALIZE' && moveTo) {
            // SOCIALIZE should approach a reachable adjacent spot, not the partner's occupied tile.
            const partnerPos = target?.gridPos || moveTo;
            const dist = Math.abs(this.gridPos.x - partnerPos.x) + Math.abs(this.gridPos.y - partnerPos.y) + Math.abs(this.gridPos.z - partnerPos.z);
            if (dist <= 1) {
                this.performAction();
            } else {
                const socialSpot = this.findAdjacentSpot(partnerPos) || moveTo;
                this.setNavigationTarget(socialSpot);
                this.state = 'moving';
            }
        } else {
            // moveTo が null または undefined の場合は移動不要
            // targetPos をクリアして即座にアクション実行
            this.clearNavigationTarget();
            this.performAction();
        }
    }

// Duplicate class declaration removed

    static failedTargetCounts = new Map();

    static invalidateRuntimeCache() {
        Character._liveRuntimeCache = null;
    }

    // --- Failed target counter with TTL/decay ---
    // Stores entries as key -> { count, lastFailTs }
    static incrFailedTarget(key) {
        const now = Date.now();
        const prev = Character.failedTargetCounts.get(key) || { count: 0, lastFailTs: 0 };
        const decayInterval = (typeof window !== 'undefined' && window.failedDecayIntervalMs) ? window.failedDecayIntervalMs : 30000;
        const delta = (now - (prev.lastFailTs || 0));
        // If last failure was long ago, decay the count
        let base = prev.count || 0;
        if (delta > decayInterval) {
            base = Math.max(0, base - Math.floor(delta / decayInterval));
        }
        const next = { count: base + 1, lastFailTs: now };
        Character.failedTargetCounts.set(key, next);
        // If threshold reached, mark temporary blacklist
    const threshold = (typeof window !== 'undefined' && window.failedTargetThreshold) ? window.failedTargetThreshold : 3;
    const blacklistMs = (typeof window !== 'undefined' && window.failedTargetBlacklistMs) ? window.failedTargetBlacklistMs : 30000;
        if (next.count >= threshold) {
            // attach blacklistUntil to entry
            next.blacklistUntil = now + blacklistMs;
            Character.failedTargetCounts.set(key, next);
            // store in separate quick lookup if desired (we keep it on same entry)
            return -1; // signal that blacklist was set
        }
        return next.count;
    }

    static getFailedCount(key) {
        const entry = Character.failedTargetCounts.get(key);
        if (!entry) return 0;
        // Apply decay on read
        const now = Date.now();
        const decayInterval = (typeof window !== 'undefined' && window.failedDecayIntervalMs) ? window.failedDecayIntervalMs : 30000;
        const delta = now - entry.lastFailTs;
        let count = entry.count;
        if (delta > decayInterval) {
            count = Math.max(0, count - Math.floor(delta / decayInterval));
        }
        return count;
    }

    static clearFailedTarget(key) {
        Character.failedTargetCounts.delete(key);
    }

    // --- Blacklist helpers ---
    static isBlacklisted(key) {
        const entry = Character.failedTargetCounts.get(key);
        if (!entry) return false;
        if (entry.blacklistUntil && Date.now() < entry.blacklistUntil) return true;
        // expired? remove blacklistUntil
        if (entry.blacklistUntil && Date.now() >= entry.blacklistUntil) {
            delete entry.blacklistUntil;
            // optionally decay count a bit
            entry.count = Math.max(0, entry.count - 1);
            Character.failedTargetCounts.set(key, entry);
            return false;
        }
        return false;
    }

    static clearBlacklist(key) {
        const entry = Character.failedTargetCounts.get(key);
        if (!entry) return;
        delete entry.blacklistUntil;
        Character.failedTargetCounts.set(key, entry);
    }

    // --- Reservation utilities (global lightweight reservation system) ---
    // Reservations are stored in window.worldReservations as key -> { owner, ts, ttl }
    static _reservationStats = { attempts: 0, fails: 0 };
    static resetTelemetryStats(chars = null) {
        Character._reservationStats = { attempts: 0, fails: 0 };
        const list = Array.isArray(chars) ? chars : (typeof window !== 'undefined' && Array.isArray(window.characters) ? window.characters : []);
        for (const c of list) {
            if (!c) continue;
            c._bfsCallCount = 0;
            c._bfsNodesExpandedTotal = 0;
            c._bfsBudgetHitCount = 0;
            c._bfsPartialPathCount = 0;
            c._totalBlockedRetries = 0;
            c._totalReplans = 0;
            c._foodSeekStartedAt = null;
            c._foodTripCount = 0;
            c._foodTripAbandonedCount = 0;
            c._foodTripTimeSum = 0;
            c._activeTrip = null;
            c._wanderTripCount = 0;
            c._wanderStraightnessSum = 0;
            c._purposefulTripCount = 0;
            c._purposefulStraightnessSum = 0;
            c._habitImitations = 0;
        }
    }

    static reserveTarget(key, owner, ttl) {
        if (typeof window === 'undefined') return false;
        if (!window.worldReservations) window.worldReservations = new Map();
        Character._reservationStats.attempts += 1;
        // allow runtime override of default TTL
        if (ttl === undefined) ttl = (typeof window !== 'undefined' && window.worldReservationTTL) ? window.worldReservationTTL : 3000;
        // cleanup expired before reserving
        Character.cleanupReservations();
        const existing = window.worldReservations.get(key);
        if (existing && (Date.now() - existing.ts) < (existing.ttl || 0) && existing.owner !== owner) {
            Character._reservationStats.fails += 1;
            return false; // already reserved by someone else
        }
        window.worldReservations.set(key, { owner, ts: Date.now(), ttl });
        return true;
    }

    static getReservation(key) {
        if (typeof window === 'undefined' || !window.worldReservations) return null;
        const r = window.worldReservations.get(key);
        if (!r) return null;
        if (Date.now() - r.ts > (r.ttl || 0)) {
            window.worldReservations.delete(key);
            return null;
        }
        return r;
    }

    static isReserved(key) {
        return !!Character.getReservation(key);
    }

    static releaseReservation(key, owner) {
        if (typeof window === 'undefined' || !window.worldReservations) return;
        const r = window.worldReservations.get(key);
        if (!r) return;
        // Only owner can release to avoid accidental deletions; allow release if owner matches
        if (!owner || r.owner === owner) {
            window.worldReservations.delete(key);
        }
    }

    static cleanupReservations() {
        if (typeof window === 'undefined' || !window.worldReservations) return;
        const now = Date.now();
        for (const [k, v] of Array.from(window.worldReservations.entries())) {
            if (!v || (v.ttl && (now - v.ts > v.ttl))) {
                window.worldReservations.delete(k);
            }
        }
    }

    static releaseReservationsByOwner(owner, exceptKeys = []) {
        if (typeof window === 'undefined' || !window.worldReservations || !owner) return;
        const keep = new Set((Array.isArray(exceptKeys) ? exceptKeys : [exceptKeys]).filter(Boolean));
        for (const [key, value] of Array.from(window.worldReservations.entries())) {
            if (value?.owner === owner && !keep.has(key)) {
                window.worldReservations.delete(key);
            }
        }
    }

    // Instance helper: release any sidestep reservation this character currently holds
    releaseReservedSidestep() {
        try {
            if (this._reservedSidestepKey) {
                Character.releaseReservation(this._reservedSidestepKey, this.id);
                this._reservedSidestepKey = null;
            }
        } catch (e) { /* ignore */ }
    }

    // Try to reserve a block for digging, remove it if reserved, and release reservation.
    // Returns true if a block was actually removed, false otherwise.
    reserveAndRemoveBlock(x, y, z, opts = {}) {
        try {
            // Protect bottom layer from general deletion, but allow an explicit rescue override
            if (y <= 0 && !(opts && opts.allowBottomRescue)) {
                this.log('reserveAndRemoveBlock: prevented removal at bottom layer', {x, y, z});
                return false;
            }

            const key = `${x},${y},${z}`;
            // Ensure recent-dig map exists
            if (typeof window !== 'undefined' && !window._recentlyDug) window._recentlyDug = new Map();
            const recentMs = (typeof window !== 'undefined' && window.recentDigCooldownMs !== undefined) ? window.recentDigCooldownMs : 10000;
            const lastT = window._recentlyDug.get(key) || 0;
            if (Date.now() - lastT < recentMs) {
                this.log('Skip digging: recently attempted', key);
                // small cooldown to avoid busy loop
                this.actionCooldown = (typeof window !== 'undefined' && window.digActionCooldown !== undefined) ? window.digActionCooldown / 1000.0 : 1.5;
                return false;
            }

            // Try to reserve the target
            const ttl = (opts.ttl !== undefined) ? opts.ttl : ((typeof window !== 'undefined' && window.worldReservationTTL) ? window.worldReservationTTL : 5000);
            const reserved = Character.reserveTarget(key, this.id, ttl);
            if (!reserved) {
                this.log('reserveAndRemoveBlock: target reserved by other, skipping', key);
                try {
                    if (typeof window !== 'undefined') {
                        if (!window._digBlockFailCounts) window._digBlockFailCounts = new Map();
                        // mark failed attempt with a future-until timestamp (backoff) so others avoid retrying immediately
                        const backoff = (typeof window !== 'undefined' && window.digFailSkipMs !== undefined) ? Number(window.digFailSkipMs) : 4000;
                        window._digBlockFailCounts.set(key, Date.now() + backoff);
                    }
                } catch (e) {}
                this.actionCooldown = 1.0;
                return false;
            }

            // Double-check the block still exists and is diggable
            const blockId = worldData.get(key);
            if (!blockId) {
                this.log('reserveAndRemoveBlock: block already gone', key);
                Character.releaseReservation(key, this.id);
                return false;
            }
            const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
            if (blockType && (blockType.diggable || blockType.isEdible)) {
                // Perform the removal
                removeBlock && removeBlock(x, y, z);
                // Mark recent dig timestamp
                window._recentlyDug.set(key, Date.now());
                // clear any transient failed-dig mark for this block since it's now removed
                try { if (typeof window !== 'undefined' && window._digBlockFailCounts) window._digBlockFailCounts.delete(key); } catch (e) {}
                // Release reservation (only if we still own it)
                Character.releaseReservation(key, this.id);
                this.log('reserveAndRemoveBlock: removed block', {x, y, z});
                return true;
            }

            // Not removable: release and return
            Character.releaseReservation(key, this.id);
            this.log('reserveAndRemoveBlock: block not removable', key);
            return false;
        } catch (e) {
            try { Character.releaseReservation(`${x},${y},${z}`, this.id); } catch (e2) {}
            return false;
        }
    }
    // Schedule a short BFS retry window with per-character growth and jitter
    _scheduleShortBfsRetry() {
        try {
            if (!this._bfsShortRetryCount) this._bfsShortRetryCount = 0;
            this._bfsShortRetryCount = Math.min(8, (this._bfsShortRetryCount || 0) + 1);
            const base = (typeof window !== 'undefined' && window.bfsRetryBaseMs !== undefined) ? Number(window.bfsRetryBaseMs) : 150;
            const per = (typeof window !== 'undefined' && window.bfsShortRetryGrowthMs !== undefined) ? Number(window.bfsShortRetryGrowthMs) : 80;
            const jitterMax = (typeof window !== 'undefined' && window.bfsShortRetryJitterMs !== undefined) ? Number(window.bfsShortRetryJitterMs) : 200;
            const extra = Math.min(1000, this._bfsShortRetryCount * per);
            const jitter = Math.floor(Math.random() * jitterMax);
            this._bfsRetryUntil = Date.now() + base + extra + jitter;
        } catch (e) {
            try { this._bfsRetryUntil = Date.now() + 250; } catch (e2) {}
        }
    }
    // --- Personality trait distance (0 = identical, 1 = opposite extremes) ---
    // Uses the 6-trait vector; missing traits default to 1.0.
    static computeTraitDistance(p1, p2) {
        const TRAITS = ['bravery', 'diligence', 'sociality', 'curiosity', 'resourcefulness', 'resilience'];
        const TRAIT_RANGE = 1.4; // max possible difference per trait (0.3 to 1.7)
        let sumSq = 0;
        for (const t of TRAITS) {
            const a = p1[t] ?? 1.0;
            const b = p2[t] ?? 1.0;
            const d = (a - b) / TRAIT_RANGE;
            sumSq += d * d;
        }
        // Normalize to [0, 1]: max sumSq is TRAITS.length when all traits are at opposite extremes
        return Math.min(1, Math.sqrt(sumSq / TRAITS.length));
    }

    // --- Group detection and per-group leader election ---
    static markGroupsDirty(characters) {
        Character._groupRefreshPending = true;
        if (Array.isArray(characters) && characters.length > 0) {
            Character._groupRefreshCharacters = characters;
        }
    }

    static maybeRefreshGroups(characters, force = false) {
        const roster = Array.isArray(characters) && characters.length > 0
            ? characters
            : (Array.isArray(Character._groupRefreshCharacters) ? Character._groupRefreshCharacters : []);
        if (roster.length === 0) return;
        const now = Date.now();
        const last = Number(Character._lastGroupRefreshAt || 0);
        if (!force && !Character._groupRefreshPending) return;
        if (!force && (now - last) < 2000) return;
        Character._lastGroupRefreshAt = now;
        Character._groupRefreshPending = false;
        Character.detectGroupsAndElectLeaders(roster);
    }

    // Call this after any event that may change the social network (e.g., after death, reproduction, or periodically)
    static detectGroupsAndElectLeaders(characters) {
        if (!characters || characters.length === 0) return;
        // 1. Build affinity graph (affinity >= threshold)
        const affinityTh = (typeof window !== 'undefined' && window.groupAffinityThreshold !== undefined)
            ? window.groupAffinityThreshold : 50;
        const roster = characters.filter(Boolean);
        const aliveRoster = roster.filter(char => char.state !== 'dead');
        const byId = new Map(aliveRoster.map(char => [char.id, char]));
        const visited = new Set();
        let groupIdCounter = 1;
        for (const char of roster) {
            char.groupId = null;
            char.role = 'worker';
        }
        for (const char of aliveRoster) {
            if (char.groupId) continue;
            // BFS to find all connected by affinity >= threshold
            const queue = [char];
            char.groupId = groupIdCounter;
            let groupMembers = [char];
            for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
                const current = queue[queueIndex];
                for (const [otherId, affinity] of current.relationships.entries()) {
                    const other = byId.get(otherId) || byId.get(String(otherId));
                    if (!other) continue;
                    const householdTie = !!current.isHouseholdTie?.(other) || !!other.isHouseholdTie?.(current);
                    if (affinity < affinityTh && !householdTie) continue;
                    if (!other.groupId) {
                        other.groupId = groupIdCounter;
                        queue.push(other);
                        groupMembers.push(other);
                    }
                }
            }
            // 2. Elect leader in this group
            if (groupMembers.length === 1) {
                // 1人グループはgroupIdもroleも外す
                groupMembers[0].groupId = null;
                groupMembers[0].role = 'worker';
            } else if (groupMembers.length > 1) {
                Character.electLeaderInGroup(groupMembers);
                groupIdCounter++;
            }
        }
        // --- グループ合併処理 ---
        Character.mergeGroupsIfPossible(characters);
    }

    // グループ合併: リーダー同士が近く友好度が高い場合グループ統合
    static mergeGroupsIfPossible(characters) {
        // すべてのリーダーを抽出
        const leaders = characters.filter(c => c.role === 'leader');
        for (let i = 0; i < leaders.length; i++) {
            for (let j = i + 1; j < leaders.length; j++) {
                const a = leaders[i], b = leaders[j];
                // 近距離かつ友好度高い場合
                const dist = Math.abs(a.gridPos.x - b.gridPos.x) + Math.abs(a.gridPos.y - b.gridPos.y) + Math.abs(a.gridPos.z - b.gridPos.z);
                const affinity = a.relationships.get(b.id) || 0;
                if (dist <= 2 && affinity >= 85 && a.groupId !== b.groupId) {
                    // 小さいgroupIdに統一
                    const minId = Math.min(a.groupId, b.groupId);
                    const maxId = Math.max(a.groupId, b.groupId);
                    for (const char of characters) {
                        if (char.groupId === maxId) char.groupId = minId;
                    }
                    // 再選出
                    const merged = characters.filter(c => c.groupId === minId);
                    Character.electLeaderInGroup(merged);
                }
            }
        }
    }

    // Elect leader within a group (list of Character)
    static electLeaderInGroup(groupMembers) {
        // グループが1人だけならリーダーにしない
        if (groupMembers.length === 1) {
            groupMembers[0].role = 'worker';
            return;
        }
        let maxFriends = -1;
        let candidates = [];
        for (const char of groupMembers) {
            let friendCount = 0;
            for (const affinity of char.relationships.values()) {
                if (affinity >= 50) friendCount++;
            }
            if (friendCount > maxFriends) {
                maxFriends = friendCount;
                candidates = [char];
            } else if (friendCount === maxFriends) {
                candidates.push(char);
            }
        }
        // candidatesが空なら、強制的に最初の1人をリーダー候補に
        if (candidates.length === 0) {
            candidates = [groupMembers[0]];
        }
        // If tie, pick the one with highest total affinity
        let leader = candidates[0];
        let maxAffinity = -Infinity;
        for (const char of candidates) {
            let totalAffinity = 0;
            for (const affinity of char.relationships.values()) {
                totalAffinity += affinity;
            }
            if (totalAffinity > maxAffinity) {
                maxAffinity = totalAffinity;
                leader = char;
            }
        }
        // Assign roles in group
        for (const char of groupMembers) {
            char.role = (char === leader) ? 'leader' : 'worker';
        }
    }
    // --- Visualize owned land: tint ground block under owned tiles ---
    visualizeOwnedLand() {
        // Only tint if a live mesh exists and worldData/blockMaterials is available
        if (!this.ownedLand || !blockMaterials) return;
        // Throttle: only redraw every 2 seconds per character
        const now = Date.now();
        if (this._lastLandVisTime && now - this._lastLandVisTime < 2000) return;
        this._lastLandVisTime = now;
        for (const key of this.ownedLand) {
            const [x, y, z] = key.split(',').map(Number);
            // Find ground block just below y (if any)
            const belowKey = `${x},${y-1},${z}`;
            const blockId = worldData.get(belowKey);
            if (blockId && blockMaterials.has(blockId)) {
                let mat = blockMaterials.get(blockId);
                // --- マテリアルが共有されている場合は複製 ---
                if (mat && (!mat._isClonedForLand || !mat._ownerId || mat._ownerId !== this.id)) {
                    // 新しいマテリアルを作成し、色を設定
                    const clonedMat = mat.clone();
                    clonedMat._isClonedForLand = true;
                    clonedMat._ownerId = this.id;
                    // Tint by role: leader=blue, worker=green
                    if (this.role === 'leader') clonedMat.color.setRGB(0.3, 0.3, 0.8);
                    else clonedMat.color.setRGB(0.2, 0.7, 0.2);
                    // 対象のメッシュを探してマテリアルを差し替え
                    if (mat.meshes && mat.meshes.length > 0) {
                        for (const mesh of mat.meshes) {
                            if (mesh.position.x === x + 0.5 && mesh.position.y === y - 1 && mesh.position.z === z + 0.5) {
                                mesh.material = clonedMat;
                            }
                        }
                    }
                    // blockMaterialsにも登録（必要なら）
                    // blockMaterials.set(blockId, clonedMat); // ←全体差し替えはしない
                } else if (mat) {
                    // 既にクローン済みなら色だけ再設定
                    if (this.role === 'leader') mat.color.setRGB(0.3, 0.3, 0.8);
                    else mat.color.setRGB(0.2, 0.7, 0.2);
                }
            }
        }
    }
    // --- Land ownership: claim current position (bounded, global index) ---
    claimCurrentLand() {
        const key = `${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`;
        if (this.ownedLand.has(key)) return; // already claimed, no-op
        // Enforce cap: evict oldest if at limit
        const CAP = 32;
        if (this.ownedLand.size >= CAP) {
            const evict = this._ownedLandQueue.shift();
            if (evict && this.ownedLand.has(evict)) {
                this.ownedLand.delete(evict);
                const globalMap = (typeof window !== 'undefined') ? window.worldTerritoryOwner : null;
                if (globalMap && globalMap.get(evict) === this.id) globalMap.delete(evict);
            }
        }
        this.ownedLand.add(key);
        this._ownedLandQueue.push(key);
        // Update global reverse index
        if (typeof window !== 'undefined') {
            if (!window.worldTerritoryOwner) window.worldTerritoryOwner = new Map();
            window.worldTerritoryOwner.set(key, this.id);
        }
    }

    // --- Check if a position is owned by another character (O(1) via global index) ---
    isLandOwnedByOther(pos) {
        const key = `${pos.x},${pos.y},${pos.z}`;
        const globalMap = (typeof window !== 'undefined') ? window.worldTerritoryOwner : null;
        if (!globalMap) return null;
        const ownerId = globalMap.get(key);
        if (!ownerId || ownerId === this.id) return null;
        // O(1) lookup via getLiveCharacterRuntime cache instead of O(N) chars.find()
        const runtime = Character.getLiveCharacterRuntime(null);
        return runtime.aliveById.get(ownerId) || null;
    }

    // --- Land contest: episodic, local rivalry instead of per-tick punishment ---
    contestLand(otherChar) {
        if (!otherChar || otherChar.state === 'dead' || otherChar.id === this.id) return;
        if ((this.groupId && otherChar.groupId && this.groupId === otherChar.groupId) || this.isHouseholdTie(otherChar)) return;

        const dist = Math.abs(this.gridPos.x - otherChar.gridPos.x) + Math.abs(this.gridPos.y - otherChar.gridPos.y) + Math.abs(this.gridPos.z - otherChar.gridPos.z);
        if (dist > 4) {
            this._uncertaintyShock = Math.max(Number(this._uncertaintyShock || 0), 0.12);
            return;
        }

        const now = Date.now();
        const cooldownMs = 7000;
        const pairKey = this.id < otherChar.id ? `${this.id}:${otherChar.id}` : `${otherChar.id}:${this.id}`;
        if (!Character._landContestCooldowns) Character._landContestCooldowns = new Map();
        const nextAllowed = Number(Character._landContestCooldowns.get(pairKey) || 0);
        if (now < nextAllowed) return;
        Character._landContestCooldowns.set(pairKey, now + cooldownMs);

        const mySupport = this.getNearbyHouseholdSupport ? this.getNearbyHouseholdSupport(3).nearbyCount : 0;
        const otherSupport = otherChar.getNearbyHouseholdSupport ? otherChar.getNearbyHouseholdSupport(3).nearbyCount : 0;
        const myScore = (this.personality.bravery * 0.55) + (this.needs.energy * 0.20) + (mySupport * 0.35);
        const otherScore = (otherChar.personality.bravery * 0.55) + (otherChar.needs.energy * 0.20) + (otherSupport * 0.35);
        const currentAff = Number(this.relationships.get(otherChar.id) || 0);
        const otherAff = Number(otherChar.relationships.get(this.id) || 0);
        const grievance = 2 + Math.random() * 3;
        this.relationships.set(otherChar.id, Math.max(0, currentAff - grievance));
        otherChar.relationships.set(this.id, Math.max(0, otherAff - grievance));
        this.noteMutualContact(otherChar);
        this._nearEnemy = true;
        otherChar._nearEnemy = true;
        // Record this conflict tile in both characters' danger memory
        const _conflictKey = `${this.gridPos.x},${this.gridPos.z}`;
        const _now_conflict = Date.now();
        if (this._dangerMemory)      this._dangerMemory.set(_conflictKey, _now_conflict);
        if (otherChar._dangerMemory) otherChar._dangerMemory.set(_conflictKey, _now_conflict);

        const globalMap = (typeof window !== 'undefined') ? window.worldTerritoryOwner : null;
        if (myScore > otherScore) {
            // Transfer loser's land — respect winner's cap
            const CAP = 32;
            for (const key of otherChar.ownedLand) {
                if (this.ownedLand.size >= CAP) break;
                this.ownedLand.add(key);
                this._ownedLandQueue.push(key);
                if (globalMap) globalMap.set(key, this.id);
            }
            otherChar.ownedLand.clear();
            otherChar._ownedLandQueue = [];
            this.needs.safety = Math.max(0, this.needs.safety - 0.6);
            otherChar.needs.safety = Math.max(0, otherChar.needs.safety - 1.4);
            otherChar._uncertaintyShock = Math.max(Number(otherChar._uncertaintyShock || 0), 0.16);
        } else {
            this.needs.safety = Math.max(0, this.needs.safety - 1.2);
            otherChar.needs.safety = Math.max(0, otherChar.needs.safety - 0.6);
            this._uncertaintyShock = Math.max(Number(this._uncertaintyShock || 0), 0.16);
            this.setNextAction('WANDER');
        }
    }

    // --- 指定座標に他キャラがいるか判定 ---
    isOccupiedByOther(x, y, z) {
        const runtime = Character.getLiveCharacterRuntime();
        const occupant = runtime.occupiedByPos?.get(`${x},${y},${z}`);
        if (!occupant) return false;
        return String(occupant.id) !== String(this.id);
    }

    // --- BFSパスファインディング（超簡素化・必ず成功版）---
    // --- 移動候補列挙関数 ---
    _getMovableGridCandidates(range = 2, includeVertical = true) {
        const candidates = [];
        for (let dx = -range; dx <= range; dx++) {
            for (let dz = -range; dz <= range; dz++) {
                const dyRange = includeVertical ? [-1, 0, 1] : [0];
                for (const dy of dyRange) {
                    if (dx === 0 && dz === 0 && dy === 0) continue;
                    const x = this.gridPos.x + dx;
                    const y = this.gridPos.y + dy;
                    const z = this.gridPos.z + dz;

                    if (y < 0 || y > maxHeight) continue;

                    const key = `${x},${y},${z}`;
                    const below = `${x},${y-1},${z}`;

                    // 空きマスで、かつ足場がある場所
                    if (!worldData.has(key) && worldData.has(below)) {
                        candidates.push({x, y, z});
                    }
                }
            }
        }
        return candidates;
    }

    // --- 到達可能な移動候補のみ取得 ---
    _getReachableGridCandidates(range = 2, includeVertical = true, maxPathLength = 10) {
        const candidates = this._getMovableGridCandidates(range, includeVertical);
        const reachable = [];

        for (const candidate of candidates) {
            const path = this.bfsPath(this.gridPos, candidate, maxPathLength);
            if (path && path.length > 0) {
                reachable.push(candidate);
            }
        }
        return reachable;
    }

    // Picks a nearby, actually-reachable waypoint biased toward `farTarget`,
    // so long-distance goals (home return, following a distant parent/child)
    // are approached via cheap local hops — the same mechanism district-bias
    // WANDER already uses safely (see setNextAction's WANDER branch) —
    // instead of one very-long-distance BFS call. Returns null if no local
    // candidate is reachable; callers should fall back to `farTarget` itself.
    pickLocalWaypointToward(farTarget, { range = 4, maxPathLength = 18 } = {}) {
        const candidates = this._getReachableGridCandidates(range, true, maxPathLength);
        if (candidates.length === 0) return null;
        const ranked = candidates
            .map(candidate => ({
                candidate,
                score: Math.random() * 1.35 +
                    Math.abs(candidate.x - farTarget.x) +
                    Math.abs(candidate.y - farTarget.y) +
                    Math.abs(candidate.z - farTarget.z)
            }))
            .sort((a, b) => a.score - b.score);
        const pool = ranked.slice(0, Math.min(4, ranked.length));
        return (pool[Math.floor(Math.random() * pool.length)] || ranked[0]).candidate;
    }

    // --- 移動方向を設定に基づいて構築 ---
    _getMovementDirections(allowDiagonal = true, allowVertical = true) {
        const dirs = [
            // 基本4方向（水平）
            {dx:1,dy:0,dz:0},{dx:-1,dy:0,dz:0},{dx:0,dy:0,dz:1},{dx:0,dy:0,dz:-1}
        ];

        // 垂直移動を許可する場合
        if (allowVertical) {
            dirs.push({dx:0,dy:1,dz:0},{dx:0,dy:-1,dz:0});
        }

        // 斜め移動を許可する場合
        if (allowDiagonal) {
            dirs.push(
                {dx:1,dy:0,dz:1},{dx:1,dy:0,dz:-1},{dx:-1,dy:0,dz:1},{dx:-1,dy:0,dz:-1}
            );

            // 垂直斜め移動
            if (allowVertical) {
                dirs.push(
                    {dx:1,dy:1,dz:0},{dx:-1,dy:1,dz:0},{dx:0,dy:1,dz:1},{dx:0,dy:1,dz:-1},
                    {dx:1,dy:-1,dz:0},{dx:-1,dy:-1,dz:0},{dx:0,dy:-1,dz:1},{dx:0,dy:-1,dz:-1}
                );
            }
        }

        return dirs;
    }

    // --- 当たり判定ヘルパーメソッド ---
    // Normalize stored worldData values to an id number (handles cave-air objects)
    _normalizeBlockVal(val) {
        if (val === undefined || val === null) return val;
        if (typeof val === 'object' && val.id !== undefined) return val.id;
        return val;
    }

    isBlockPassable(blockVal) {
        const blockId = this._normalizeBlockVal(blockVal);
        if (blockId === undefined || blockId === null) return true;

        const passableIds = getPassableBlockIdsCached();
        if (passableIds.has(blockId)) return true;

        const blockType = getBlockTypeByIdCached(blockId);
        if (!blockType) return true;

        // Wood trunks are solid — characters must path around them, not through them.
        // Leaf blocks remain passable (visually thin, and blocking them causes BFS failures
        // in dense canopy where no clear route exists).
        return false;
    }

    // --- 移動可能性チェック（当たり判定＋頭上チェック） ---
    // fromPos defaults to the character's actual current position (correct for a real,
    // immediate single step). Path validation must instead pass the preceding path node —
    // otherwise a multi-step staircase gets compared against the character's original
    // position instead of the previous step, and a perfectly walkable 1-block-at-a-time
    // ascent gets rejected as 'too_high' once it's 2+ blocks above where the path started.
    canMoveToPosition(x, y, z, fromPos = this.gridPos) {
        // 移動先の障害物チェック
        const blockId = worldData.get(`${x},${y},${z}`);
        if (!this.isBlockPassable(blockId)) {
            return { canMove: false, reason: 'blocked_by_solid' };
        }

        // 頭上チェック（キャラクターの高さを考慮）
        const aboveBlockId = worldData.get(`${x},${y + 1},${z}`);
        if (!this.isBlockPassable(aboveBlockId)) {
            return { canMove: false, reason: 'blocked_by_ceiling' };
        }

        // Allow stepping up by 1 block if footing exists at destination or one below
        const dy = y - fromPos.y;
        if (dy > 1) return { canMove: false, reason: 'too_high' };
        if (dy === 1) {
            // require that destination has footing (block under it) or it's ground level
            const belowDest = `${x},${y-1},${z}`;
            if (!worldData.has(belowDest) && y !== 0) {
                return { canMove: false, reason: 'no_footing_for_step' };
            }
        }

        // Prevent walking into unsupported mid-air cells: require footing under destination
        // unless the destination itself is cave air or ground level
        const belowKey = `${x},${y-1},${z}`;
        const destVal = worldData.get(`${x},${y},${z}`);
        const destIsCave = destVal && typeof destVal === 'object' && destVal.cave;
        if (y > 0 && !worldData.has(belowKey) && !destIsCave) {
            return { canMove: false, reason: 'no_footing' };
        }

        // Don't step into a cell occupied by another character
        if (this.isOccupiedByOther(x, y, z)) return { canMove: false, reason: 'occupied_by_char' };

        return { canMove: true };
    }

    // Check only static solid collisions along a world-space segment.
    // Dynamic occupancy is intentionally ignored here to avoid congestion jitter.
    canTraverseWorldSegment(fromWorldPos, toWorldPos) {
        if (!fromWorldPos || !toWorldPos) return { canMove: true };
        const segment = toWorldPos.clone().sub(fromWorldPos);
        const length = segment.length();
        if (length <= 0.0001) return { canMove: true };

        const dir = segment.clone().normalize();
        // Sample every ~0.25 voxel to prevent tunneling through thin corners.
        const samples = Math.max(1, Math.ceil(length / 0.25));

        // Step-up: when the next path node is 1 block higher than current gridPos,
        // the interpolation arc sweeps through the step-surface block (solid floor we are
        // climbing ONTO). Use path data — not per-frame dy which is always tiny — to exempt
        // that one solid tile from the body check so movement is not falsely blocked.
        const _nextNode = this.path && this.path.length > 0 ? this.path[0] : null;
        const isStepUp = _nextNode !== null && _nextNode.y === this.gridPos.y + 1;
        const stepDestGx = isStepUp ? _nextNode.x : -1;
        const stepDestGz = isStepUp ? _nextNode.z : -1;
        const stepFromGy = isStepUp ? this.gridPos.y : -1;

        for (let i = 1; i <= samples; i++) {
            const t = i / samples;
            const sample = fromWorldPos.clone().add(dir.clone().multiplyScalar(length * t));
            const gx = Math.floor(sample.x);
            const gy = Math.floor(sample.y);
            const gz = Math.floor(sample.z);

            // During a step-up move, the block at the destination column at the origin Y
            // is the step surface we are climbing ONTO — not a wall. Skip body check for it.
            const isStepSurface = isStepUp && gx === stepDestGx && gz === stepDestGz && gy === stepFromGy;

            if (!isStepSurface) {
                const bodyVal = worldData.get(`${gx},${gy},${gz}`);
                if (!this.isBlockPassable(bodyVal)) {
                    return { canMove: false, reason: 'segment_blocked_by_solid', at: { x: gx, y: gy, z: gz } };
                }
            }

            const headVal = worldData.get(`${gx},${gy + 1},${gz}`);
            if (!this.isBlockPassable(headVal)) {
                return { canMove: false, reason: 'segment_blocked_by_ceiling', at: { x: gx, y: gy + 1, z: gz } };
            }
        }

        return { canMove: true };
    }

    // When forward movement is blocked by static geometry, try sliding along one axis.
    // This keeps movement feeling less sticky around corners without allowing wall clipping.
    tryWallSlideMove(direction, moveDistance) {
        if (!direction || moveDistance <= 0) return null;

        const from = this.mesh?.position?.clone?.();
        if (!from) return null;

        const absX = Math.abs(direction.x || 0);
        const absZ = Math.abs(direction.z || 0);
        if (absX < 0.0001 && absZ < 0.0001) return null;

        const primaryAxis = absX >= absZ ? 'x' : 'z';
        const secondaryAxis = primaryAxis === 'x' ? 'z' : 'x';
        const axes = [primaryAxis, secondaryAxis];

        for (const axis of axes) {
            const axisDir = direction[axis] || 0;
            if (Math.abs(axisDir) < 0.0001) continue;

            const candidate = from.clone();
            candidate[axis] += Math.sign(axisDir) * moveDistance;

            const traverse = this.canTraverseWorldSegment(from, candidate);
            if (!traverse.canMove) continue;

            // Ensure the candidate cell itself is still a valid standing/moving cell.
            const gx = Math.floor(candidate.x);
            const gy = Math.floor(candidate.y);
            const gz = Math.floor(candidate.z);
            const check = this.canMoveToPosition(gx, gy, gz);
            if (!check.canMove) continue;

            return candidate;
        }

        return null;
    }

    shouldIgnoreDynamicOccupancy(actionType = this.action?.type) {
        return actionType === 'COLLECT_FOOD' || actionType === 'EAT';
    }

    // --- 統一された経路探索システム ---
    findPathTo(destination, options = {}) {
        const {
            maxSteps = 128,
            allowDiagonal = true,
            allowVertical = true,
            directMoveThreshold = 3,
            ignoreOccupied = false
        } = options;

        return this.bfsPath(this.gridPos, destination, maxSteps, allowDiagonal, allowVertical, directMoveThreshold, ignoreOccupied);
    }

    // --- Strict path check: returns path only if goal is actually reached (no partial paths) ---
    // Used by findClosestFood and AI_rulebase reachability checks.
    // bfsPath returns partial paths when goal is unreachable; this method treats those as null.
    // ignoreOccupied: skip isOccupiedByOther check (use for reachability tests, not actual movement)
    findPath(from, to, options = {}) {
        const maxSteps = options.maxSteps || 192;
        const ignoreOccupied = options.ignoreOccupied || false;
        const path = this.bfsPath(from, to, maxSteps, true, true, 3, ignoreOccupied);
        if (!path || path.length === 0) return null;
        const last = path[path.length - 1];
        if (last.x !== to.x || last.y !== to.y || last.z !== to.z) return null;
        return path;
    }

    // --- BFS経路探索（統合版） ---
    bfsPath(start, goal, maxStep = 128, allowDiagonal = true, allowVertical = true, directMoveThreshold = 3, ignoreOccupied = false) {
        // Greedy best-first search using Manhattan heuristic.
        const directDist = Math.abs(start.x - goal.x) + Math.abs(start.y - goal.y) + Math.abs(start.z - goal.z);
        if (directDist <= 1) return [goal];
        this._bfsCallCount = (this._bfsCallCount || 0) + 1;

        const key = (p) => `${p.x},${p.y},${p.z}`;
        const parent = new Map();
        const visited = new Set();
        visited.add(key(start));
        let steps = 0;
        let bestCandidate = start;
        let bestH = directDist;

        // Pre-compute movement directions once — constant throughout the search.
        // Cache the common (true, true) case at the class level to avoid repeated allocation.
        const dirs = (allowDiagonal && allowVertical)
            ? (Character._moveDirsCacheFull || (Character._moveDirsCacheFull = this._getMovementDirections(true, true)))
            : this._getMovementDirections(allowDiagonal, allowVertical);

        // Binary min-heap for O(log K) pop instead of O(K) linear scan.
        // Each entry: { pos, h } where h is the pre-computed Manhattan heuristic.
        const heap = [{ pos: start, h: directDist }];
        const _heapPush = (item) => {
            heap.push(item);
            let i = heap.length - 1;
            while (i > 0) {
                const p = (i - 1) >> 1;
                if (heap[p].h <= heap[i].h) break;
                const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp;
                i = p;
            }
        };
        const _heapPop = () => {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length > 0) {
                heap[0] = last;
                let i = 0;
                for (;;) {
                    const l = 2 * i + 1, r = 2 * i + 2;
                    let s = i;
                    if (l < heap.length && heap[l].h < heap[s].h) s = l;
                    if (r < heap.length && heap[r].h < heap[s].h) s = r;
                    if (s === i) break;
                    const tmp = heap[s]; heap[s] = heap[i]; heap[i] = tmp;
                    i = s;
                }
            }
            return top;
        };

        while (heap.length > 0 && steps < maxStep) {
            const node = _heapPop();
            const cur = node.pos;
            steps++;

            if (node.h < bestH) { bestH = node.h; bestCandidate = cur; }

            if (cur.x === goal.x && cur.y === goal.y && cur.z === goal.z) {
                this._bfsNodesExpandedTotal = (this._bfsNodesExpandedTotal || 0) + steps;
                const path = [];
                let c = cur;
                while (c && (c.x !== start.x || c.y !== start.y || c.z !== start.z)) {
                    path.push(c);
                    c = parent.get(key(c));
                }
                path.reverse();
                return path;
            }

            for (const d of dirs) {
                const nx = cur.x + d.dx, ny = cur.y + d.dy, nz = cur.z + d.dz;
                if (ny < 0 || ny > maxHeight) continue;
                const nkey = `${nx},${ny},${nz}`;
                if (visited.has(nkey)) continue;

                const blockId = worldData.get(nkey);
                if (!this.isBlockPassable(blockId)) continue;
                if (ny > 0) {
                    const below = `${nx},${ny-1},${nz}`;
                    const hasFooting = worldData.has(below);
                    if (!hasFooting && ny > 1) continue;
                }
                const aboveBlockId = worldData.get(`${nx},${ny+1},${nz}`);
                if (!this.isBlockPassable(aboveBlockId)) continue;
                if (d.dy > 0 && Math.abs(ny - cur.y) > 2) continue;
                if (!ignoreOccupied && this.isOccupiedByOther(nx, ny, nz)) continue;
                if (this._isDiagonalCornerMoveBlocked(cur, {x:nx,y:ny,z:nz}, ignoreOccupied)) continue;

                visited.add(nkey);
                parent.set(nkey, cur);
                const nh = Math.abs(nx - goal.x) + Math.abs(ny - goal.y) + Math.abs(nz - goal.z);
                _heapPush({ pos: { x: nx, y: ny, z: nz }, h: nh });
            }
        }

        // No path found: return best partial path toward goal
        this._bfsNodesExpandedTotal = (this._bfsNodesExpandedTotal || 0) + steps;
        if (steps >= maxStep) {
            this._bfsBudgetHitCount = (this._bfsBudgetHitCount || 0) + 1;
        }
        if (bestCandidate && (bestCandidate.x !== start.x || bestCandidate.y !== start.y || bestCandidate.z !== start.z)) {
            this._bfsPartialPathCount = (this._bfsPartialPathCount || 0) + 1;
            const path = [];
            let c = bestCandidate;
            while (c && (c.x !== start.x || c.y !== start.y || c.z !== start.z)) {
                path.push(c);
                c = parent.get(key(c));
            }
            path.reverse();
            return path.length > 0 ? path : null;
        }

        return null;
    }

    // --- シェルター探索（bak_game.js準拠）---
    findShelter(isNight) {
        // Look for empty spots with cover above, or cave air
        for (let dy = 0; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                for (let dz = -2; dz <= 2; dz++) {
                    const x = this.gridPos.x + dx, y = this.gridPos.y + dy, z = this.gridPos.z + dz;
                    const key = `${x},${y},${z}`;
                    const val = worldData.get(key);
                    // Recognize cave air as shelter
                    if (val && typeof val === 'object' && val.cave) return {x, y, z};
                    if (!val) {
                        // 上にブロックがあるか
                        let covered = false;
                        for (let i = 1; i <= 2; i++) {
                            const above = worldData.get(`${x},${y+i},${z}`);
                            if (above && ((typeof above === 'object' && above.cave) || (typeof above === 'number' && above !== BLOCK_TYPES.AIR.id))) covered = true;
                        }
                        if (covered) return {x, y, z};
                    }
                }
            }
        }
        return null;
    }

    // --- 掘れる避難場所探索 ---
    findDiggableShelterSpot() {
        // 周囲の掘れるブロックで、上に空間があるもの
        for (let dy = 0; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                for (let dz = -2; dz <= 2; dz++) {
                    const x = this.gridPos.x + dx, y = this.gridPos.y + dy, z = this.gridPos.z + dz;
                    const key = `${x},${y},${z}`;
                    const rawVal = worldData.get(key);
                    const blockId = this._normalizeBlockVal(rawVal);
                    const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
                    if (blockType && blockType.diggable) {
                        // 上に空間
                        let air = true;
                        for (let i = 1; i <= 2; i++) {
                            if (worldData.has(`${x},${y+i},${z}`)) air = false;
                        }
                        if (air) return {x, y, z};
                    }
                }
            }
        }
        return null;
   }

    createMorphologyProfile(sourceTraits = this.appearanceProfile || this.personality) {
        const skin = getActiveSkin();
        return skin ? skin.createMorphology(sourceTraits) : null;
    }

    _createMorphologyProfile_unused(sourceTraits) {
        const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
        const traits = sourceTraits || {};
        const bravery    = traits.bravery    ?? 1.0;
        const diligence  = traits.diligence  ?? 1.0;
        const sociality  = traits.sociality  ?? 1.0;
        const curiosity  = traits.curiosity  ?? 1.0;
        const resilience = traits.resilience ?? 1.0;

        // ─────────────────────────────────────────────────────────────────────────
        // VOXEL ART CHIBI — fixed proportions, each part is one proud clean block
        // Silhouette: massive lime pom (top) → skin face → lime jacket → olive belt
        //             → brown pants → black feet.  Head+hair = 48% of total height.
        // ─────────────────────────────────────────────────────────────────────────

        // ── Legs (brown pants) + feet (black) ─────────────────────────────────────
        const footH = 0.10, footW = 0.20, footD = 0.24;
        const legSpacingX = 0.09;
        const shinH = 0.18, shinW = 0.14, shinD = 0.13;
        const thighH = 0.16, thighW = 0.16, thighD = 0.14;

        // ── Pelvis (olive inner-shirt belt) ───────────────────────────────────────
        const pelvisH = 0.10, pelvisW = 0.36, pelvisD = 0.22;

        // ── Torso (lime jacket) ────────────────────────────────────────────────────
        const torsoH = 0.22, torsoW = 0.42, torsoD = 0.24;

        // ── Y centres (stacked from ground) ───────────────────────────────────────
        const footCenterY   = footH  / 2;                                // 0.050
        const shinCenterY   = footH  + shinH  / 2;                       // 0.190
        const thighCenterY  = footH  + shinH  + thighH  / 2;             // 0.360
        const pelvisCenterY = footH  + shinH  + thighH  + pelvisH / 2;   // 0.490
        const bodyBottom    = footH  + shinH  + thighH  + pelvisH;       // 0.540
        const torsoCenterY  = bodyBottom + torsoH / 2;                   // 0.650
        const bodyTop       = bodyBottom + torsoH;                       // 0.760

        // ── Arms (lime jacket sleeves + skin forearms) ────────────────────────────
        const upperArmH = 0.18, upperArmW = 0.14, upperArmD = 0.14;
        const forearmH  = 0.13, forearmW  = 0.12, forearmD  = 0.11;
        const armSpacingX     = torsoW / 2 + upperArmW / 2 - 0.02;       // 0.260
        const upperArmCenterY = bodyTop - upperArmH / 2 - 0.01;          // 0.660
        const forearmCenterY  = upperArmCenterY - upperArmH / 2 - forearmH / 2;  // 0.505

        // ── Head (squarish, clear chibi) ──────────────────────────────────────────
        // headW intentionally close to torsoW so the jacket "hugs" the face width.
        const headW = 0.36, headH = 0.30, headD = 0.32;
        const neckGap     = 0.02;
        const headCenterY = bodyTop + neckGap + headH / 2;               // 0.930

        // ── Hair — ONE massive pom block: the dominant voxel art feature ──────────
        // Width 2.1× head, depth 1.7× head.  Overlaps 8% into head top (natural).
        const hairTopH = 0.46;
        const hairTopW = 0.76;
        const hairTopD = 0.54;
        const hairTopLocalY = headH / 2 + hairTopH / 2 - hairTopH * 0.08; // 0.343
        // Side panels hidden — one block only, no curtains breaking the silhouette
        const hairCapW = 0.001, hairCapH = 0.001, hairCapD = 0.001, hairCapLocalY = 0;
        const hairSideW = 0.001, hairSideH = 0.001, hairSideD = 0.001;
        const hairSideLocalX = 0, hairSideLocalY = 0;

        // ── Halo — hidden ─────────────────────────────────────────────────────────
        const haloW = 0.001, haloH = 0.001, haloD = 0.001, haloLocalY = 0;

        // ── Eyes — big dark squares (chibi expressiveness) ────────────────────────
        const eyeW = headW * 0.265;          // ~0.095
        const eyeH = headH * 0.300;          // ~0.090
        const eyeD = 0.028;
        const eyeLocalX = headW * 0.228;     // ~0.082 — spaced apart
        const eyeLocalY = headH * 0.080;     // ~0.024 — just above centre
        const eyeLocalZ = headD / 2 + eyeD / 2;

        // ── Nose (orange block, centred — uses mouth/IM slot) ─────────────────────
        const mouthW = headW * 0.170;        // ~0.061
        const mouthH = headH * 0.190;        // ~0.057
        const mouthD = 0.040;
        const mouthY = eyeLocalY - eyeH * 0.80 - mouthH * 0.50;   // ~-0.038
        const mouthLocalZ = headD / 2 + mouthD / 2;

        // ── Cheeks, highlights, brows, wings — all hidden ─────────────────────────
        const cheekW = 0.001, cheekH = 0.001, cheekD = 0.001;
        const cheekLocalX = 0, cheekLocalY = 0, cheekLocalZ = headD / 2;
        const eyeHLW = 0.001, eyeHLH = 0.001, eyeHLD = 0.001;
        const eyeHLLocalX = 0, eyeHLLocalY = 0, eyeHLLocalZ = headD / 2;
        const browW = 0.001, browH = 0.001, browD = 0.001;
        const browLocalX = 0, browLocalY = 0, browLocalZ = headD / 2;
        const wingZ = 0;
        const wingUpperW = 0.001, wingUpperH = 0.001, wingUpperD = 0.001;
        const wingUpperLocalX = 0, wingUpperLocalY = 0;
        const wingLowerW = 0.001, wingLowerH = 0.001, wingLowerD = 0.001;
        const wingLowerLocalX = 0, wingLowerLocalY = 0;

        // ── Misc ──────────────────────────────────────────────────────────────────
        const shadowRadius    = 0.28;
        const carriedItemSize = 0.26;
        const carriedItemY    = headCenterY + headH * 0.32;
        const carriedItemZ    = headD / 2 + 0.08;

        return {
            torsoH, torsoW, torsoD, torsoCenterY, bodyBottom, bodyTop,
            pelvisH, pelvisW, pelvisD, pelvisCenterY,
            thighH, thighW, thighD, thighCenterY,
            shinH, shinW, shinD, shinCenterY,
            footH, footW, footD, footCenterY,
            legSpacingX,
            upperArmH, upperArmW, upperArmD, upperArmCenterY,
            forearmH, forearmW, forearmD, forearmCenterY,
            armSpacingX,
            headW, headH, headD, neckGap, headCenterY,
            hairTopW, hairTopH, hairTopD, hairTopLocalY,
            hairCapW, hairCapH, hairCapD, hairCapLocalY,
            hairSideH, hairSideW, hairSideD, hairSideLocalX, hairSideLocalY,
            haloW, haloH, haloD, haloLocalY,
            eyeW, eyeH, eyeD, eyeLocalX, eyeLocalY, eyeLocalZ,
            cheekW, cheekH, cheekD, cheekLocalX, cheekLocalY, cheekLocalZ,
            mouthW, mouthH, mouthD, mouthY, mouthLocalZ,
            eyeHLW, eyeHLH, eyeHLD, eyeHLLocalX, eyeHLLocalY, eyeHLLocalZ,
            browW, browH, browD, browLocalX, browLocalY, browLocalZ,
            wingZ,
            wingUpperW, wingUpperH, wingUpperD, wingUpperLocalX, wingUpperLocalY,
            wingLowerW, wingLowerH, wingLowerD, wingLowerLocalX, wingLowerLocalY,
            shadowRadius, carriedItemSize, carriedItemY, carriedItemZ,
            // Legacy aliases
            bodyHeight: bodyTop,
            bodyRow1Y: torsoCenterY, bodyRow1H: torsoH, bodyRow1W: torsoW, bodyDepth: torsoD,
            bodyRow2Y: null, bodyRow3Y: null, bodyRow4Y: null, bodyRow5Y: null,
            headHeight: headH,
            eyeRadius: Math.min(eyeW, eyeH) / 2,
            eyeSpacing: eyeLocalX,
            eyeY: eyeLocalY,
            faceZ: eyeLocalZ,
            mouthRadius: 0.02,
            wingW: 0.001, wingH: 0.001, wingD: 0.001,
            wingLocalX: 0, wingLocalY: 0,
        };
    }

    applyMorphologyToMeshes() {
        if (!this.morphology || !this.body || !this.head) return;
        const m = this.morphology;

        this.body.position.set(0, m.torsoCenterY, 0);
        if (this.pelvis)      this.pelvis.position.set(0, m.pelvisCenterY, 0);
        // Legs
        if (this.leftThigh)   this.leftThigh.position.set( -m.legSpacingX, m.thighCenterY,  0);
        if (this.rightThigh)  this.rightThigh.position.set( m.legSpacingX, m.thighCenterY,  0);
        if (this.leftShin)    this.leftShin.position.set(  -m.legSpacingX, m.shinCenterY,   0);
        if (this.rightShin)   this.rightShin.position.set(  m.legSpacingX, m.shinCenterY,   0);
        if (this.leftFoot)    this.leftFoot.position.set(  -m.legSpacingX, m.footCenterY,   m.footD * 0.12);
        if (this.rightFoot)   this.rightFoot.position.set(  m.legSpacingX, m.footCenterY,   m.footD * 0.12);
        // Arms
        if (this.leftArm)     this.leftArm.position.set(  -m.armSpacingX, m.upperArmCenterY, 0);
        if (this.rightArm)    this.rightArm.position.set(   m.armSpacingX, m.upperArmCenterY, 0);
        if (this.leftForearm)  this.leftForearm.position.set( -m.armSpacingX, m.forearmCenterY, 0);
        if (this.rightForearm) this.rightForearm.position.set(  m.armSpacingX, m.forearmCenterY, 0);
        // Wings (angled outward, behind torso)
        if (this.leftWingUpper)  this.leftWingUpper.position.set( -m.wingUpperLocalX, m.wingUpperLocalY, m.wingZ);
        if (this.rightWingUpper) this.rightWingUpper.position.set(  m.wingUpperLocalX, m.wingUpperLocalY, m.wingZ);
        if (this.leftWingLower)  this.leftWingLower.position.set(  -m.wingLowerLocalX, m.wingLowerLocalY, m.wingZ);
        if (this.rightWingLower) this.rightWingLower.position.set(   m.wingLowerLocalX, m.wingLowerLocalY, m.wingZ);
        // Head
        this.head.position.y = m.headCenterY;
        if (this.iconAnchor)  this.iconAnchor.position.set(0, m.headH * 0.70, 0);
        // Head children
        if (this.leftEye)    this.leftEye.position.set(  -m.eyeLocalX,    m.eyeLocalY,   m.eyeLocalZ);
        if (this.rightEye)   this.rightEye.position.set(   m.eyeLocalX,   m.eyeLocalY,   m.eyeLocalZ);
        if (this.mouth)      this.mouth.position.set(0, m.mouthY, m.mouthLocalZ);
        if (this.leftEyeHL)  this.leftEyeHL.position.set(  -m.eyeHLLocalX, m.eyeHLLocalY, m.eyeHLLocalZ);
        if (this.rightEyeHL) this.rightEyeHL.position.set(   m.eyeHLLocalX, m.eyeHLLocalY, m.eyeHLLocalZ);
        if (this.leftBrow)   this.leftBrow.position.set(    -m.browLocalX,  m.browLocalY,  m.browLocalZ);
        if (this.rightBrow)  this.rightBrow.position.set(    m.browLocalX,  m.browLocalY,  m.browLocalZ);
        if (this.leftCheek)  this.leftCheek.position.set( -m.cheekLocalX, m.cheekLocalY, m.cheekLocalZ);
        if (this.rightCheek) this.rightCheek.position.set(  m.cheekLocalX, m.cheekLocalY, m.cheekLocalZ);
        if (this.hairTop)    this.hairTop.position.set(0, m.hairTopLocalY, 0);
        if (this.hairCapTop) this.hairCapTop.position.set(0, m.hairCapLocalY, 0);
        if (this.hairSideL)  this.hairSideL.position.set( -m.hairSideLocalX, m.hairSideLocalY, 0);
        if (this.hairSideR)  this.hairSideR.position.set(  m.hairSideLocalX, m.hairSideLocalY, 0);
        if (this.halo)       this.halo.position.set(0, m.haloLocalY, 0);
        // Util
        if (this.carriedItemMesh) this.carriedItemMesh.position.set(m.carriedItemX ?? 0, m.carriedItemY, m.carriedItemZ);
        if (this.shadowMesh) simIO().updateShadowGeometry(this.shadowMesh, m.shadowRadius);
    }

// ...existing code...
    constructor(scene, startPos, id, genes = null) {
        this.log('Character constructed', { id, startPos, genes });
        this.id = id;
        this.scene = scene;

        // --- 行動カウント系 ---
        this.childCount = 0;
        this.digCount = 0;
        this.buildCount = 0;
        this.eatCount = 0;
        this.children = [];
        // --- 移動距離カウント ---
        this.moveDistance = 0;
        // --- 年齢・世代 ---
        this.age = 0; // seconds lived (incremented for all characters, not just children)
        this.generation = 0;
        // Slight lifespan variance prevents cohort-wide synchronized old-age collapse.
        this._lifespanMultiplier = 0.9 + Math.random() * 0.2; // ~90% to ~110%
        // --- Love timer for heart mark ---
        this.loveTimer = 0;
        this.lovePhase = null; // 'showing', 'completed', null

        // --- Home absorption animation state ---
        // phase: 'entering' | 'inside' | 'leaving' | null
        // timer: 0→1 over ABSORB_DURATION seconds
        this._homeAbsorb = null;

        // --- Social role assignment ---
        this.role = 'worker'; // All start as worker; leader emerges via group detection
        this.groupId = null; // Will be set by group detection
        // --- Owned land (set of grid keys, capped) ---
        this.ownedLand = new Set();
        this._ownedLandQueue = []; // eviction deque for cap enforcement

        // AI & State
        this.gridPos = startPos;
        this.homePosition = null; this.provisionalHome = null;
        this.inventory = [null, null, null, null, null, null, null, null, null, null]; // 10スロットに拡張
        this.needs = {
            hunger: 80 + Math.random() * 10,
            energy: 80 + Math.random() * 10,
            safety: 100,
            social: 80 + Math.random() * 10
        };
        // fatReserve: energy buffer stored as body fat (0–fatReserveCap).
        // Fills when well-fed (hunger overflow above 90), burns before hunger hits crisis.
        // Reflected visually as body/torso width.
        const fatReserveInitialMin = (typeof window !== 'undefined' && window.fatReserveInitialMin !== undefined) ? Number(window.fatReserveInitialMin) : 20;
        const fatReserveInitialRange = (typeof window !== 'undefined' && window.fatReserveInitialRange !== undefined) ? Number(window.fatReserveInitialRange) : 10;
        this.fatReserve = fatReserveInitialMin + Math.random() * fatReserveInitialRange;
        // needsが0以下なら強制回復
        for (const k of ['hunger','energy','safety','social']) {
            if (this.needs[k] === undefined || this.needs[k] <= 0) {
                this.needs[k] = 80 + Math.random()*10;
            }
        }
        const _defaultTraits = {
            bravery:         0.3 + Math.random() * 0.7,
            diligence:       0.3 + Math.random() * 0.7,
            // --- pseudo-evolution traits (added for Anlife-like drift) ---
            sociality:       0.3 + Math.random() * 0.7, // seeks social earlier; modulates socialThreshold
            curiosity:       0.3 + Math.random() * 0.7, // drives exploration probability
            resourcefulness: 0.3 + Math.random() * 0.7, // proactive foraging threshold
            resilience:      0.3 + Math.random() * 0.7, // energy stress tolerance
        };
        // Merge: genes values override defaults; missing keys fall back to random defaults.
        this.personality = genes ? { ..._defaultTraits, ...genes } : _defaultTraits;
        // Short/mid-term adaptive tendencies (learned during lifetime, not inherited directly).
        this.adaptiveTendencies = {
            forage: 0,
            rest: 0,
            social: 0,
            explore: 0,
        };
        this._learningTick = 0;
        this._cultureTick = 0;
        this._habitImitations = 0;
        this._knownFoodSpots = new Map(); // "x,y,z" → timestamp; experienced chars remember food locations (TTL 60s)
        this._failedFoodTargets = new Map(); // local food-path failures should not globally hide fruit from the whole society
        this._busyFoodTargets = new Map(); // short-lived contention memory keeps hungry chars from dog-piling the same fruit
        this._dangerMemory = new Map(); // "x,z" → timestamp; danger sites (conflict/death) to avoid when wandering (TTL 180s)
        // Disease state (SIR model): null='susceptible', 'infected', 'recovered'
        // _diseaseTimer counts down remaining duration; _immuneTimer counts immune window after recovery.
        this._diseaseState = null;
        this._diseaseTimer = 0;
        this._immuneTimer  = 0;
        this._diseaseTransmitTick = Math.random() * 3; // stagger transmission checks
        // Pregnancy: when set, movement slows and belly grows; birth happens when timer expires.
        this._pregnant = false;
        this._pregnancyTimer = 0;
        this._pendingBabyGenes = null; // { childColor, childGenes } cached at conception
        this._parentalTimer = 0;       // parental investment countdown after birth (stay near child)
        this._lastChildId  = null;
        this.appearanceProfile = { ...this.personality };
        this.morphology = this.createMorphologyProfile(this.appearanceProfile);
        this.state = 'idle';
        this.action = null;
        this.targetPos = null;
        this.movementSpeed = 1.5;
        this.actionCooldown = Math.random() * 3 + 1;
        this.bobTime = Math.random() * 100;
        this.actionAnim = { active: false, timer: 0, duration: 0.4 };
        this.relationships = new Map();
        this._relationshipContactAt = new Map();
        this.bfsFailCount = 0;

        const visuals = simIO().createCharacterVisuals(this, this.scene) || {};
        this.mesh = visuals.mesh;
        this.bodyMaterial = visuals.bodyMaterial;
        this.body = visuals.body;
        this.head = visuals.head;
        this.iconAnchor = visuals.iconAnchor;
        this.eyeMaterial = visuals.eyeMaterial;
        this.leftEye = visuals.leftEye;
        this.rightEye = visuals.rightEye;
        this.eyeMeshes = visuals.eyeMeshes || [this.leftEye, this.rightEye].filter(Boolean);
        this.mouth = visuals.mouth;
        this.leftArm = visuals.leftArm;
        this.rightArm = visuals.rightArm;
        this.mouth      = visuals.mouth;
        this.leftEyeHL  = visuals.leftEyeHL;
        this.rightEyeHL = visuals.rightEyeHL;
        this.leftBrow   = visuals.leftBrow;
        this.rightBrow  = visuals.rightBrow;
        this.bodyRow2 = null;  // humanoid design has no pyramid rows
        this.bodyRow3 = null;
        this.bodyRow4 = null;
        this.bodyRow5 = null;
        this.pelvis       = visuals.pelvis;
        this.leftThigh    = visuals.leftThigh;
        this.rightThigh   = visuals.rightThigh;
        this.leftShin     = visuals.leftShin;
        this.rightShin    = visuals.rightShin;
        this.leftFoot     = visuals.leftFoot;
        this.rightFoot    = visuals.rightFoot;
        this.leftForearm  = visuals.leftForearm;
        this.rightForearm = visuals.rightForearm;
        this.leftWingUpper  = visuals.leftWingUpper;
        this.rightWingUpper = visuals.rightWingUpper;
        this.hairTop = visuals.hairTop;
        this.hairCapTop = visuals.hairCapTop;
        this.hairSideL = visuals.hairSideL;
        this.hairSideR = visuals.hairSideR;
        this.halo = visuals.halo;
        this.leftCheek = visuals.leftCheek;
        this.rightCheek = visuals.rightCheek;
        this.hairMaterial = visuals.hairMaterial;
        this.hairCapMaterial = visuals.hairCapMaterial;
        this.skinMaterial = visuals.skinMaterial;
        this.leftWingLower  = visuals.leftWingLower;
        this.rightWingLower = visuals.rightWingLower;
        this.carriedItemMesh = visuals.carriedItemMesh;
        this.shadowMesh = visuals.shadowMesh;
        this.thoughtBubble = visuals.thoughtBubble;

        this.applyMorphologyToMeshes();
        this.updateColorFromPersonality();
        this.updateWorldPosFromGrid();

        const _m = this.morphology;
        this._bodyRow1RestY  = _m ? _m.torsoCenterY    : 0.630;
        this._bodyRow2RestY  = _m ? _m.pelvisCenterY   : 0.445;  // pelvis
        this._bodyRow3RestY  = _m ? _m.thighCenterY    : 0.325;  // thigh
        this._bodyRow4RestY  = _m ? _m.shinCenterY     : 0.175;  // shin
        this._bodyRow5RestY  = _m ? _m.footCenterY     : 0.045;  // foot
        this._headRestY      = _m ? _m.headCenterY     : 1.010;
        this._armRestY       = _m ? _m.upperArmCenterY : 0.660;
        this._forearmRestY   = _m ? _m.forearmCenterY  : 0.505;

        // Hide individual body parts from the camera — InstancedMesh handles rendering.
        // Eyes and mouth (children of head) stay on layer 0 since they follow head rotation.
        // Selection indicator is a ground ring (world.js _selectionRing), not individual Box meshes.
        if (typeof window !== 'undefined' && window._instancedCharRenderer) {
            for (const part of [
                this.body, this.pelvis,
                this.leftThigh, this.rightThigh, this.leftShin, this.rightShin, this.leftFoot, this.rightFoot,
                this.leftArm, this.rightArm, this.leftForearm, this.rightForearm,
                this.leftWingUpper, this.rightWingUpper, this.leftWingLower, this.rightWingLower,
                this.head, this.shadowMesh,
                this.halo, this.hairTop, this.hairCapTop, this.hairSideL, this.hairSideR,
                this.mouth, this.leftEye, this.rightEye, this.leftEyeHL, this.rightEyeHL,
                this.leftBrow, this.rightBrow, this.leftCheek, this.rightCheek,
            ]) {
                if (part) part.layers.set(31);
            }
        }

    // --- Liveliness: breathing and glance state ---
    this._breathPhase = Math.random() * Math.PI * 2;
    this._breathRate = 0.6 + Math.random() * 0.8; // slow cycle
    this._breathAmp = 0.02 + Math.random() * 0.03; // small scale amplitude
    this._lookTargetPos = null; // {x,y,z} or null
    this._lookLerp = 0.12; // smoothing for head turns
    this._idleGlanceTimer = Math.random() * 6 + 2;
    this._idleGlanceInterval = 4 + Math.random() * 6;
    this._lookHoldTimer = 0;
    this._randomHeadOffset = 0;
    // --- Step / gait state (for foot-bob & arm sync) ---
    this._stepPhase = Math.random() * Math.PI * 2;
    this._stepOffset = Math.random() * Math.PI * 2;
    this._stepFreqBase = 6.0; // base step freq multiplier for movement
    this._stepAmp = 0.06; // vertical bob amplitude (grid units)
    this._swayAmp = 0.05; // lateral sway amplitude
    this._lastMoveProgressTime = Date.now();
    // Visual-only micro gestures add lived-in motion without continuous heavy effects.
    this._microGesture = null;
    this._lastMicroGestureTs = 0;
    this._idleGestureTimer = 1.5 + Math.random() * 3.5;
    this._idleGestureCooldown = 4.5 + Math.random() * 3.0;
    // Adaptive visual LOD for busy scenes: UI/render only, no sim logic changes.
    this._visualUpdateAccumulator = 0;
    this._lastBubbleRefreshTs = 0;
    this._lastBubbleHtml = '';
    this._lastBubbleTheme = '';
    this._lastBubbleVisible = false;

        // --- Action icon (for action effect) ---
        this.actionIconDiv = visuals.actionIconDiv;

        // Ensure a global lightweight reservation map exists to avoid duplicate targets
        if (typeof window !== 'undefined') {
            if (!window.worldReservations) window.worldReservations = new Map();
        }
    }

    static applyInitialAgeSpread(targetChars = []) {
        const ratioRaw = (typeof window !== 'undefined' && window.initialAgeMaxRatio !== undefined)
            ? Number(window.initialAgeMaxRatio) : 0.5;
        const ratio = Math.max(0, Math.min(1, Number.isFinite(ratioRaw) ? ratioRaw : 0.5));
        const maturityAge = (typeof window !== 'undefined' && window.childMaturitySeconds !== undefined)
            ? Number(window.childMaturitySeconds) : 60;

        targetChars.forEach(c => {
            if (!c) return;
            const lifespan = (typeof c.getEffectiveLifespan === 'function') ? c.getEffectiveLifespan() : ((typeof window !== 'undefined' && window.characterLifespan) || 240);
            const spreadUnit = Math.random();
            c.age = spreadUnit * lifespan * ratio;
            c.maturityAge = maturityAge;
            c.isChild = c.age < maturityAge;

            if (typeof c.movementSpeed === 'number' && typeof c._preChildMovementSpeed !== 'number') {
                c._preChildMovementSpeed = c.movementSpeed;
            }
            if (c.isChild) {
                if (typeof c._preChildMovementSpeed === 'number') c.movementSpeed = c._preChildMovementSpeed * 0.88;
                if (c.mesh?.scale?.set) c.mesh.scale.set(0.72, 0.72, 0.72);
                if (c.body?.scale?.set) c.body.scale.set(0.72, 0.72, 0.72);
                if (c.head?.scale?.set) c.head.scale.set(0.72, 0.72, 0.72);
            } else {
                if (typeof c._preChildMovementSpeed === 'number') c.movementSpeed = c._preChildMovementSpeed;
                if (c.mesh?.scale?.set) c.mesh.scale.set(1, 1, 1);
                if (c.body?.scale?.set) c.body.scale.set(1, 1, 1);
                if (c.head?.scale?.set) c.head.scale.set(1, 1, 1);
            }
        });
    }

    // --- 全キャラクターのrelationshipsを一括初期化 ---
    static initializeAllRelationships(characters) {
        if (!characters || characters.length === 0) return;
    const affinityMin = (typeof window !== 'undefined' && window.initialAffinityMin !== undefined) ? window.initialAffinityMin : 20;
    let affinityMax = (typeof window !== 'undefined' && window.initialAffinityMax !== undefined) ? window.initialAffinityMax : 40;
    const globalMaxAffinity = (typeof window !== 'undefined' && window.maxAffinity !== undefined) ? window.maxAffinity : 100;
    if (affinityMax > globalMaxAffinity) affinityMax = globalMaxAffinity;
        for (let i = 0; i < characters.length; i++) {
            const a = characters[i];
            for (let j = i + 1; j < characters.length; j++) {
                const b = characters[j];
                if (a.id !== b.id) {
                    const val = affinityMin + Math.random() * (affinityMax - affinityMin);
                    a.relationships.set(b.id, val);
                    b.relationships.set(a.id, val);
                }
            }
        }
    }

    static getLiveCharacterRuntime(chars = null, { force = false } = {}) {
        const sourceChars = Array.isArray(chars)
            ? chars
            : ((typeof window !== 'undefined' && Array.isArray(window.characters))
                ? window.characters
                : ((typeof characters !== 'undefined' && Array.isArray(characters)) ? characters : []));
        const simTickBucket = (typeof window !== 'undefined' && Number.isFinite(window._simTick))
            ? Number(window._simTick)
            : Math.floor(Date.now() / 120);
        const cached = Character._liveRuntimeCache;
        if (!force && cached && cached.bucket === simTickBucket && cached.size === sourceChars.length) {
            return cached;
        }

        const alive = [];
        const aliveById = new Map();
        const occupiedByPos = new Map();
        const groupCounts = new Map();
        const spatialBuckets = new Map();
        for (const char of sourceChars) {
            if (!char || char.state === 'dead') continue;
            alive.push(char);
            aliveById.set(String(char.id), char);
            if (char.gridPos) {
                occupiedByPos.set(`${char.gridPos.x},${char.gridPos.y},${char.gridPos.z}`, char);
                const sx = Math.floor(char.gridPos.x / 4);
                const sy = Math.floor(char.gridPos.y / 2);
                const sz = Math.floor(char.gridPos.z / 4);
                const bucketKey = `${sx},${sy},${sz}`;
                if (!spatialBuckets.has(bucketKey)) spatialBuckets.set(bucketKey, []);
                spatialBuckets.get(bucketKey).push(char);
            }
            if (char.groupId) {
                groupCounts.set(char.groupId, (groupCounts.get(char.groupId) || 0) + 1);
            }
        }

        const runtime = {
            bucket: simTickBucket,
            size: sourceChars.length,
            alive,
            aliveById,
            occupiedByPos,
            spatialBuckets,
            groupCounts
        };
        Character._liveRuntimeCache = runtime;
        return runtime;
    }

    getNearbyCharacters(searchRange = 4) {
        const runtime = Character.getLiveCharacterRuntime();
        if (!this.gridPos) return [];
        const range = Math.max(1, Number(searchRange) || 4);
        const bucketRadiusX = Math.ceil(range / 4);
        const bucketRadiusY = Math.ceil(Math.max(1, range) / 2);
        const bucketRadiusZ = Math.ceil(range / 4);
        const sx = Math.floor(this.gridPos.x / 4);
        const sy = Math.floor(this.gridPos.y / 2);
        const sz = Math.floor(this.gridPos.z / 4);
        const nearby = [];

        for (let bx = sx - bucketRadiusX; bx <= sx + bucketRadiusX; bx++) {
            for (let by = sy - bucketRadiusY; by <= sy + bucketRadiusY; by++) {
                for (let bz = sz - bucketRadiusZ; bz <= sz + bucketRadiusZ; bz++) {
                    const bucket = runtime.spatialBuckets?.get(`${bx},${by},${bz}`);
                    if (!bucket) continue;
                    for (const char of bucket) {
                        if (!char || char.id === this.id || char.state === 'dead' || !char.gridPos) continue;
                        const dist = Math.abs(this.gridPos.x - char.gridPos.x)
                            + Math.abs(this.gridPos.y - char.gridPos.y)
                            + Math.abs(this.gridPos.z - char.gridPos.z);
                        if (dist > 0 && dist <= range) nearby.push({ char, dist });
                    }
                }
            }
        }
        return nearby;
    }

    // --- キャラ削除時のクリーンアップ ---
    dispose() {
        // 頭上アイコン・吹き出しをDOMから除去
        if (this.thoughtBubble && this.thoughtBubble.parentNode) {
            this.thoughtBubble.parentNode.removeChild(this.thoughtBubble);
        }
        if (this.actionIconDiv && this.actionIconDiv.parentNode) {
            this.actionIconDiv.parentNode.removeChild(this.actionIconDiv);
        }
        // 3Dオブジェクトも念のためdispose
        if (this.mesh && this.mesh.parent) {
            this.mesh.parent.remove(this.mesh);
        }
        // メッシュのメモリ解放
        if (this.body) {
            this.body.geometry && this.body.geometry.dispose();
            this.body.material && this.body.material.dispose();
        }
        if (this.head) {
            this.head.geometry && this.head.geometry.dispose();
            this.head.material && this.head.material.dispose();
        }
        if (this.leftArm) {
            this.leftArm.geometry && this.leftArm.geometry.dispose();
            this.leftArm.material && this.leftArm.material.dispose();
        }
        if (this.rightArm) {
            this.rightArm.geometry && this.rightArm.geometry.dispose();
            this.rightArm.material && this.rightArm.material.dispose();
        }
        if (this.leftEye) {
            this.leftEye.geometry && this.leftEye.geometry.dispose();
            this.leftEye.material && this.leftEye.material.dispose();
        }
        if (this.rightEye) {
            this.rightEye.geometry && this.rightEye.geometry.dispose();
            this.rightEye.material && this.rightEye.material.dispose();
        }
        if (this.mouth) {
            this.mouth.geometry && this.mouth.geometry.dispose();
            this.mouth.material && this.mouth.material.dispose();
        }
        if (this.shadowMesh) {
            this.shadowMesh.geometry && this.shadowMesh.geometry.dispose();
            this.shadowMesh.material && this.shadowMesh.material.dispose();
        }
        if (this.carriedItemMesh) {
            this.carriedItemMesh.geometry && this.carriedItemMesh.geometry.dispose();
            this.carriedItemMesh.material && this.carriedItemMesh.material.dispose();
        }
    }
    // --- AI & Action Methods ---
    findClosestPartner() {
        let best = null;
        let bestScore = -Infinity;
        const baseRange = (typeof window !== 'undefined' && window.perceptionRange !== undefined) ? Number(window.perceptionRange) : 3;
        const sociality = Math.max(0, Math.min(1.5, Number(this.personality?.sociality || 0.7)));
        const { nearbyRadius } = this.getSupportModelParams();
        const { trustedTieBonus, socialAnchorBias } = this.getSocialDecisionParams();
        const { acquaintance } = this.getRelationshipThresholds();
        const searchRange = Math.max(baseRange + Math.round(socialAnchorBias * 2), nearbyRadius, 2 + Math.round(sociality * 2));

        const preferred = this.getPreferredSupportTarget(searchRange);
        if (preferred?.char) return preferred.char;

        const nearbyChars = this.getNearbyCharacters(searchRange);
        for (const entry of nearbyChars) {
            const char = entry.char;
            const dist = entry.dist;
            const affinity = Number(this.relationships.get(char.id) || 0);
            const relationClass = this.getRelationshipClass(char.id);
            const familiarTie = affinity >= acquaintance;
            const householdTie = this.isHouseholdTie(char);
            const anchored = String(this._socialAnchorId || '') === String(char.id) && (familiarTie || householdTie);
            const sameGroupBonus = (this.groupId && char.groupId && this.groupId === char.groupId) ? 8 : 0;
            const trustBonus = householdTie
                ? trustedTieBonus * 1.2
                : (relationClass === 'bonded'
                    ? trustedTieBonus
                    : (relationClass === 'ally'
                        ? trustedTieBonus * 0.65
                        : (familiarTie ? trustedTieBonus * 0.35 : 0)));
            const anchorBonus = anchored ? trustedTieBonus * (0.35 + (socialAnchorBias * 0.65)) : 0;
            const distancePenalty = dist * (anchored || householdTie || relationClass === 'ally' || relationClass === 'bonded' || familiarTie ? 5.4 : 9);
            const score = affinity + sameGroupBonus + trustBonus + anchorBonus + (householdTie ? 10 : 0) - distancePenalty + (Math.random() * 1.5);
            if (score > bestScore) {
                bestScore = score;
                best = char;
            }
        }
        return best;
    }

    getPreferredSupportTarget(maxDistance = null) {
        const { nearbyRadius, groupBonus, allyPresenceBonus } = this.getSupportModelParams();
        const { trustedTieBonus, socialAnchorBias } = this.getSocialDecisionParams();
        const { acquaintance } = this.getRelationshipThresholds();
        const searchRange = Math.max(2, Number.isFinite(Number(maxDistance)) ? Number(maxDistance) : (nearbyRadius * 2));
        let best = null;
        let bestScore = -Infinity;

        const nearbyChars = this.getNearbyCharacters(searchRange);
        for (const entry of nearbyChars) {
            const char = entry.char;
            const dist = entry.dist;

            const affinity = Number(this.relationships.get(char.id) || 0);
            const relationClass = this.getRelationshipClass(char.id);
            const sameGroup = !!this.groupId && !!char.groupId && this.groupId === char.groupId;
            const strongTie = relationClass === 'ally' || relationClass === 'bonded';
            const familiarTie = affinity >= acquaintance;
            const householdTie = this.isHouseholdTie(char);
            const anchored = String(this._socialAnchorId || '') === String(char.id) && (familiarTie || householdTie);
            if (!sameGroup && !strongTie && !familiarTie && !anchored && !householdTie) continue;

            const tieStrength = Math.max(0, Math.min(1,
                (affinity / 100) +
                (sameGroup ? groupBonus : 0) +
                (strongTie ? allyPresenceBonus : 0) +
                (anchored ? allyPresenceBonus : 0) +
                (householdTie ? allyPresenceBonus * 1.1 : 0)
            ));
            const normalizedDistance = dist / Math.max(1, searchRange);
            const familiarBonus = familiarTie ? ((trustedTieBonus * 0.45) / 100) : 0;
            const score = tieStrength + (strongTie ? (trustedTieBonus / 100) : familiarBonus) + (anchored ? socialAnchorBias : 0) + (householdTie ? (trustedTieBonus / 85) : 0) - normalizedDistance + (Math.random() * 0.05);
            if (score > bestScore) {
                const adjacent = this.findAdjacentSpot(char.gridPos);
                bestScore = score;
                best = {
                    char,
                    targetPos: adjacent || char.gridPos,
                    pullStrength: tieStrength,
                    distance: dist,
                    relationClass: householdTie ? 'household' : (strongTie ? relationClass : (familiarTie ? 'familiar' : relationClass))
                };
            }
        }

        return best;
    }

    isHouseholdTie(other) {
        const otherId = typeof other === 'object' ? other?.id : other;
        if (otherId === undefined || otherId === null) return false;
        if (this._lovePartnerId === otherId) return true;
        if (Array.isArray(this.parentIds) && this.parentIds.includes(otherId)) return true;
        if (Array.isArray(this.children) && this.children.includes(otherId)) return true;
        // Sibling: shares at least one parent. Requires the full character object (not just
        // an id) since it needs the other side's parentIds too.
        if (typeof other === 'object' && Array.isArray(this.parentIds) && Array.isArray(other?.parentIds)) {
            if (this.parentIds.some(pid => other.parentIds.includes(pid))) return true;
        }
        return false;
    }

    getSimTimeSeconds() {
        if (typeof window !== 'undefined') {
            if (Number.isFinite(Number(window.worldTime))) return Number(window.worldTime);
            if (Number.isFinite(Number(window._simTick))) return Number(window._simTick) * 0.25;
        }
        return Date.now() / 1000;
    }

    touchRelationshipRecency(otherId, timestamp = null) {
        if (otherId === undefined || otherId === null || String(otherId) === String(this.id)) return;
        if (!this._relationshipContactAt) this._relationshipContactAt = new Map();
        const t = Number.isFinite(Number(timestamp)) ? Number(timestamp) : this.getSimTimeSeconds();
        this._relationshipContactAt.set(String(otherId), t);
    }

    noteMutualContact(other, timestamp = null) {
        const otherChar = typeof other === 'object' ? other : null;
        const otherId = otherChar?.id ?? other;
        if (otherId === undefined || otherId === null) return;
        const t = Number.isFinite(Number(timestamp)) ? Number(timestamp) : this.getSimTimeSeconds();
        this.touchRelationshipRecency(otherId, t);
        if (otherChar && typeof otherChar.touchRelationshipRecency === 'function') {
            otherChar.touchRelationshipRecency(this.id, t);
        }
    }

    getNearbyHouseholdSupport(maxDistance = null) {
        const { aliveById } = Character.getLiveCharacterRuntime();
        const { nearbyRadius } = this.getSupportModelParams();
        const searchRange = Math.max(1, Number.isFinite(Number(maxDistance)) ? Number(maxDistance) : (nearbyRadius + 1));
        let nearbyCount = 0;
        let strongestAffinity = 0;
        let target = null;
        let nearestDistance = Infinity;

        const householdIds = new Set([
            this._lovePartnerId,
            ...(Array.isArray(this.parentIds) ? this.parentIds : []),
            ...(Array.isArray(this.children) ? this.children : [])
        ].filter(id => id !== undefined && id !== null && String(id) !== String(this.id)));

        for (const otherId of householdIds) {
            const char = aliveById.get(String(otherId));
            if (!char?.gridPos) continue;
            const dist = Math.abs(this.gridPos.x - char.gridPos.x) + Math.abs(this.gridPos.y - char.gridPos.y) + Math.abs(this.gridPos.z - char.gridPos.z);
            if (dist <= searchRange) {
                nearbyCount++;
                strongestAffinity = Math.max(strongestAffinity, Number(this.relationships.get(char.id) || 0));
                if (dist < nearestDistance) {
                    nearestDistance = dist;
                    target = char;
                }
            }
        }

        return {
            hasNearby: nearbyCount > 0,
            nearbyCount,
            strongestAffinity,
            target
        };
    }

    findClosestFood() {
        // Result cache: avoid re-running expensive A* search when nothing has changed.
        // Cache key: grid position + sim tick (globalThis.window._simTick if available, else Date.now bucket).
        // TTL: 8 ticks (= 2 sim-seconds at dt=0.25). Invalidated when character moves.
        const _tick = (typeof globalThis !== 'undefined' && globalThis.window?._simTick != null)
            ? globalThis.window._simTick
            : Math.floor(Date.now() / 250);
        // Check cache validity; keep stale cache as fallback for budget overflow.
        const _posKey = `${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`;
        const _staleResult = this._foodSearchCache ? this._foodSearchCache.result : undefined;
        if (this._foodSearchCache &&
            this._foodSearchCache.pos === _posKey &&
            (_tick - this._foodSearchCache.tick) < 8) {
            return this._foodSearchCache.result; // fresh cache hit — free
        }
        this._foodSearchCache = null; // will be populated at end of method

        // Global per-tick BFS budget: cap the number of full food searches per sim tick
        // to prevent 150+ hungry characters from all running BFS simultaneously.
        // Fresh cache hits (above) are free. Over-budget calls return stale cache or null.
        {
            if (Character._foodSeekBudgetTick !== _tick) {
                Character._foodSeekBudgetTick = _tick;
                Character._foodSeekBudgetUsed = 0;
            }
            const maxBudget = 50;
            if (Character._foodSeekBudgetUsed >= maxBudget) {
                // Return stale cache result if available — better than null which causes
                // aggressive retry spam every tick with no backoff.
                return _staleResult !== undefined ? _staleResult : null;
            }
            Character._foodSeekBudgetUsed++;
        }

        // Expire stale spatial-memory entries (TTL 60s = approximate fruit respawn window)
        if (this._knownFoodSpots && this._knownFoodSpots.size > 0) {
            const now = Date.now();
            for (const [k, ts] of this._knownFoodSpots) {
                if (now - ts > 60000) this._knownFoodSpots.delete(k);
            }
        }

        if (this._busyFoodTargets && this._busyFoodTargets.size > 0) {
            const now = Date.now();
            for (const [k, until] of this._busyFoodTargets) {
                if (now >= until) this._busyFoodTargets.delete(k);
            }
        }

        const foodRetryMs = Math.max(5000, Number((typeof window !== 'undefined' && window.foodTargetRetrySeconds !== undefined) ? window.foodTargetRetrySeconds : 25) * 1000);
        const starvationPressure = Number(this.needs?.hunger || 0) <= 10 || Number(this._starvationTimer || 0) > 0;
        const candidates = [];
        forEachWorldKeyOfTypes(getFoodBlockTypeIds(), (key) => {
            // Skip positions that this character recently failed to reach, but only briefly.
            const _failTs = this._failedFoodTargets?.get(key);
            if (_failTs !== undefined) {
                if (Date.now() - _failTs < foodRetryMs) return;
                this._failedFoodTargets.delete(key);
            }
            const reservation = Character.getReservation(key);
            let reservationPenalty = 0;
            if (reservation && reservation.owner !== this.id) {
                if (!starvationPressure) return;
                reservationPenalty = 4.5;
            }
            if (this._busyFoodTargets?.has(key) && !starvationPressure) return;
            if (Character.isBlacklisted(key) && !starvationPressure) return;

            const [x, y, z] = key.split(',').map(Number);
            const adjacentSpots = this.findAdjacentSpots ? this.findAdjacentSpots({ x, y, z }) : [];
            if (!adjacentSpots || adjacentSpots.length === 0) return;
            const baseDist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            const knownMultiplier = this._knownFoodSpots?.has(key) ? 0.5 : 1;
            const approachCandidates = adjacentSpots.slice(0, 4).map(spot => ({ x: spot.x, y: spot.y, z: spot.z }));
            approachCandidates.forEach((adjacentSpot, spotIndex) => {
                const occupiedPenalty = this.isOccupiedByOther(adjacentSpot.x, adjacentSpot.y, adjacentSpot.z) ? 3 : 0;
                const score = (baseDist * knownMultiplier) + (spotIndex * 0.4) + occupiedPenalty + reservationPenalty;
                candidates.push({ x, y, z, key, adjacentSpot, approachCandidates, score });
            });
        });

        candidates.sort((a, b) => a.score - b.score);

        let closest = null;
        let bestReachableScore = Infinity;
        const maxPathChecks = starvationPressure ? 32 : (this.needs.hunger <= 20 ? 16 : 8);
        const searchWindows = [{ start: 0, end: Math.min(8, candidates.length) }];
        if (candidates.length > 8) {
            // Wider later pass helps hungry chars escape locally contested fruit clusters.
            searchWindows.push({ start: 8, end: Math.min(maxPathChecks, candidates.length) });
        }
        for (const window of searchWindows) {
            for (let i = window.start; i < window.end; i++) {
                const candidate = candidates[i];
                const distToAdjacent = Math.abs(this.gridPos.x - candidate.adjacentSpot.x)
                    + Math.abs(this.gridPos.y - candidate.adjacentSpot.y)
                    + Math.abs(this.gridPos.z - candidate.adjacentSpot.z);
                const path = this.findPath ? this.findPath(this.gridPos, candidate.adjacentSpot, { ignoreOccupied: true }) : null;
                const isReachableNow = distToAdjacent === 0 || (path && path.length > 0);
                if (!isReachableNow) continue;

                const pathLen = distToAdjacent === 0 ? 0 : path.length;
                const reachableScore = candidate.score + (pathLen * 0.35);
                if (reachableScore < bestReachableScore) {
                    bestReachableScore = reachableScore;
                    closest = {
                        x: candidate.x,
                        y: candidate.y,
                        z: candidate.z,
                        approachSpot: { ...candidate.adjacentSpot },
                        approachCandidates: Array.isArray(candidate.approachCandidates)
                            ? candidate.approachCandidates.map(spot => ({ ...spot }))
                            : [{ ...candidate.adjacentSpot }]
                    };
                }
            }
            if (closest) break;
        }

        // Do not fall back to unreachable fruit blocks here.
        // Chasing visually-near but path-blocked food can trap hungry characters
        // in long WANDER loops even when other reachable fruit exists nearby.

        // On-miss invalidation: purge remembered spots that no longer have food
        if (this._knownFoodSpots) {
            for (const k of this._knownFoodSpots.keys()) {
                if (!worldData.has(k)) this._knownFoodSpots.delete(k);
            }
        }

        // Track food-seek outcome for telemetry diagnostics
        this._lastFoodSeekFailed = (closest === null);
        this._lastFoodSeekHadCandidates = candidates.length > 0;

        // Write result cache
        this._foodSearchCache = {
            pos: `${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`,
            tick: _tick,
            result: closest
        };

        return closest;
    }

    findClosestWood() {
        let minDist = Infinity, closest = null;
        // 認識範囲を元に戻す（5→4に調整）
        const searchRange = 4;
        forEachWorldKeyOfTypes(getWoodBlockTypeIds(), (key) => {
            const [x, y, z] = key.split(',').map(Number);
            const dist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            if (dist < minDist && dist <= searchRange) {
                minDist = dist;
                closest = {x, y, z};
            }
        });

        return closest;
    }

    findClosestStone() {
        let minDist = Infinity, closest = null;
        forEachWorldKeyOfTypes(getStoneBlockTypeIds(), (key) => {
            const [x, y, z] = key.split(',').map(Number);
            const dist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            if (dist < minDist) { minDist = dist; closest = {x, y, z}; }
        });
        return closest;
    }

    // Curios are rare on purpose (world.js:curioSpawnRate ~1%) and need their
    // own dedicated seek: findDiggableBlock() (used by generic PRIORITY 10
    // work) always finds grass/dirt right underfoot first, so a rare, usually
    // far-away curio would otherwise never be reached.
    findClosestCurio() {
        let minDist = Infinity, closest = null;
        forEachWorldKeyOfTypes(getCurioBlockTypeIds(), (key) => {
            const [x, y, z] = key.split(',').map(Number);
            const dist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            if (dist < minDist) { minDist = dist; closest = {x, y, z}; }
        });
        return closest;
    }

    // 周囲に石があるかチェック
    hasStoneNearby() {
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dz = -2; dz <= 2; dz++) {
                    const x = this.gridPos.x + dx;
                    const y = this.gridPos.y + dy;
                    const z = this.gridPos.z + dz;
                    const key = `${x},${y},${z}`;
                    const blockId = worldData.get(key);
                    if (blockId) {
                        const type = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
                        if (type && type.diggable && (type.name === 'Stone' || type.name.includes('Stone') || type.name === 'STONE')) {
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }

    findDiggableBlock() {
        let minDist = Infinity, closest = null;
        forEachWorldKeyOfTypes(getDiggableBlockTypeIds(), (key) => {
            const [x, y, z] = key.split(',').map(Number);
            const dist = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            if (dist < minDist) { minDist = dist; closest = {x, y, z}; }
        });
        return closest;
    }

    findAdjacentSpots(target, { preferUnoccupied = true } = {}) {
        if (!target) return [];

        const rankSpots = (spots = []) => {
            const deduped = [];
            const seen = new Set();
            for (const spot of spots) {
                if (!spot || spot.x === undefined || spot.y === undefined || spot.z === undefined) continue;
                const spotKey = `${spot.x},${spot.y},${spot.z}`;
                if (seen.has(spotKey)) continue;
                seen.add(spotKey);
                const occupied = this.isOccupiedByOther(spot.x, spot.y, spot.z);
                const distanceFromSelf = Math.abs(this.gridPos.x - spot.x) + Math.abs(this.gridPos.y - spot.y) + Math.abs(this.gridPos.z - spot.z);
                const occupancyPenalty = (preferUnoccupied && occupied) ? 4 : 0;
                const verticalPenalty = Math.abs(this.gridPos.y - spot.y) * 0.25;
                deduped.push({ x: spot.x, y: spot.y, z: spot.z, _score: distanceFromSelf + occupancyPenalty + verticalPenalty });
            }
            deduped.sort((a, b) => a._score - b._score);
            return deduped.map(({ _score, ...spot }) => spot);
        };

        const precomputed = [];
        if (target.approachSpot) precomputed.push(target.approachSpot);
        if (Array.isArray(target.approachCandidates)) precomputed.push(...target.approachCandidates);
        const rankedPrecomputed = rankSpots(precomputed);
        if (rankedPrecomputed.length > 0) return rankedPrecomputed;

        // Y座標も考慮し、段差・落下・ジャンプ可能な隣接スポットを返す（bak_game.jsロジック準拠）
        const directions = [
            {dx:1, dy:0, dz:0}, {dx:-1, dy:0, dz:0}, {dx:0, dy:0, dz:1}, {dx:0, dy:0, dz:-1},
            {dx:0, dy:1, dz:0}, {dx:0, dy:-1, dz:0}
        ];
        const candidates = [];
        for (const dir of directions) {
            const x = target.x + dir.dx;
            const y = target.y + dir.dy;
            const z = target.z + dir.dz;
            if (y < 0 || y > maxHeight) continue;
            const key = `${x},${y},${z}`;
            const below = `${x},${y-1},${z}`;
            if (!worldData.has(below)) continue;
            if (worldData.has(key)) continue;
            if (Math.abs(y - target.y) > 1) continue;

            const occupied = this.isOccupiedByOther(x, y, z);
            const distanceFromSelf = Math.abs(this.gridPos.x - x) + Math.abs(this.gridPos.y - y) + Math.abs(this.gridPos.z - z);
            const occupancyPenalty = (preferUnoccupied && occupied) ? 4 : 0;
            const verticalPenalty = Math.abs(this.gridPos.y - y) * 0.25;
            candidates.push({ x, y, z, _score: distanceFromSelf + occupancyPenalty + verticalPenalty });
        }

        candidates.sort((a, b) => a._score - b._score);
        return candidates.map(({ _score, ...spot }) => spot);
    }

    findAdjacentSpot(target) {
        const candidates = this.findAdjacentSpots(target);
        return candidates.length > 0 ? candidates[0] : null;
    }

    pickCompactHomeSpot(basePos = this.gridPos) {
        const base = (basePos && basePos.x !== undefined && basePos.y !== undefined && basePos.z !== undefined)
            ? { x: basePos.x, y: basePos.y, z: basePos.z }
            : (this.gridPos ? { ...this.gridPos } : null);
        if (!base) return null;

        const anchors = [];
        const householdSupport = this.getNearbyHouseholdSupport ? this.getNearbyHouseholdSupport(5) : null;
        const supportTarget = householdSupport?.target || null;
        if (supportTarget?.homePosition) anchors.push(supportTarget.homePosition);
        if (supportTarget?.provisionalHome) anchors.push(supportTarget.provisionalHome);

        if (typeof window !== 'undefined' && Array.isArray(window.characters)) {
            for (const other of window.characters) {
                if (!other || other.id === this.id || other.state === 'dead') continue;
                const otherHome = other.homePosition || other.provisionalHome;
                if (!otherHome) continue;
                const dist = Math.abs(base.x - otherHome.x) + Math.abs(base.z - otherHome.z);
                if (dist <= 6) anchors.push(otherHome);
            }
        }

        if (anchors.length === 0) return { ...base };

        let bestSpot = { ...base };
        let bestScore = Infinity;
        const seen = new Set();

        for (const anchor of anchors) {
            const candidateSpots = this.findAdjacentSpots(anchor, { preferUnoccupied: true });
            for (const spot of candidateSpots) {
                if (!spot || spot.x === undefined || spot.y === undefined || spot.z === undefined) continue;
                const spotKey = `${spot.x},${spot.y},${spot.z}`;
                if (seen.has(spotKey)) continue;
                seen.add(spotKey);
                if (worldData.has(spotKey) || worldFunctionalStructures.has(spotKey) || this.isOccupiedByOther(spot.x, spot.y, spot.z)) continue;

                const footingKey = `${spot.x},${spot.y - 1},${spot.z}`;
                if (spot.y > 0 && !worldData.has(footingKey)) continue;

                const fromBase = Math.abs(base.x - spot.x) + Math.abs(base.y - spot.y) + Math.abs(base.z - spot.z);
                const fromAnchor = Math.abs(anchor.x - spot.x) + Math.abs(anchor.y - spot.y) + Math.abs(anchor.z - spot.z);

                const above1 = worldData.get(`${spot.x},${spot.y + 1},${spot.z}`);
                const above2 = worldData.get(`${spot.x},${spot.y + 2},${spot.z}`);
                const coveredPenalty = (above1 ? 3.5 : 0) + (above2 ? 2.0 : 0);

                let openSides = 0;
                for (const dir of [{dx:1,dz:0},{dx:-1,dz:0},{dx:0,dz:1},{dx:0,dz:-1}]) {
                    const bodyKey = `${spot.x + dir.dx},${spot.y},${spot.z + dir.dz}`;
                    const headKey = `${spot.x + dir.dx},${spot.y + 1},${spot.z + dir.dz}`;
                    if (!worldData.has(bodyKey) && !worldData.has(headKey)) openSides++;
                }
                const opennessPenalty = (4 - openSides) * 0.75;

                const score = fromBase + Math.abs(fromAnchor - 2) * 0.8 + Math.abs(spot.y - base.y) * 0.35 + coveredPenalty + opennessPenalty;
                if (score < bestScore) {
                    bestScore = score;
                    bestSpot = { x: spot.x, y: spot.y, z: spot.z };
                }
            }
        }

        return bestSpot;
    }

    rememberBusyFoodTarget(target, ttlMs = null) {
        if (!target || target.x === undefined || target.y === undefined || target.z === undefined) return;
        if (!this._busyFoodTargets) this._busyFoodTargets = new Map();
        const configuredMs = (typeof window !== 'undefined' && window.foodBusyRetryMs !== undefined)
            ? Number(window.foodBusyRetryMs)
            : 2200;
        const hungerBonus = Number(this.needs?.hunger || 100) <= 15 ? -900 : 0;
        const ttl = Math.max(600, Number(ttlMs ?? configuredMs) + hungerBonus + Math.floor(Math.random() * 250));
        this._busyFoodTargets.set(`${target.x},${target.y},${target.z}`, Date.now() + ttl);
    }

    tryRetargetFoodApproach() {
        if (!this.action || !['COLLECT_FOOD', 'EAT'].includes(this.action.type) || !this.action.target) return false;
        const target = this.action.target;
        const currentMoveKey = this.targetPos ? `${this.targetPos.x},${this.targetPos.y},${this.targetPos.z}` : null;
        const candidates = this.findAdjacentSpots(target, { preferUnoccupied: true });
        for (const spot of candidates) {
            const spotKey = `${spot.x},${spot.y},${spot.z}`;
            if (spotKey === currentMoveKey) continue;
            if (this.isOccupiedByOther(spot.x, spot.y, spot.z)) continue;
            const path = this.findPath ? this.findPath(this.gridPos, spot, { ignoreOccupied: true }) : null;
            const alreadyThere = this.gridPos.x === spot.x && this.gridPos.y === spot.y && this.gridPos.z === spot.z;
            if (alreadyThere || (path && path.length > 0)) {
                this.log('Retargeting food approach to alternate adjacent spot', { from: currentMoveKey, to: spotKey });
                this.setNavigationTarget(spot);
                this.clearNavigationState({ clearTarget: false, resetBlockedRetry: true });
                this.state = 'moving';
                return true;
            }
        }

        this.rememberBusyFoodTarget(target);
        const altFood = this.findClosestFood ? this.findClosestFood() : null;
        if (altFood) {
            const altKey = `${altFood.x},${altFood.y},${altFood.z}`;
            const currentKey = `${target.x},${target.y},${target.z}`;
            if (altKey !== currentKey) {
                const altSpot = altFood.approachSpot || (this.findAdjacentSpot ? this.findAdjacentSpot(altFood) : null);
                if (altSpot) {
                    this.log('Switching to alternate fruit after local contention', { from: currentKey, to: altKey });
                    this.setNextAction(this.action.type, altFood, altSpot);
                    return true;
                }
            }
        }

        return false;
    }

    canDigDown() {
        const blockBelowPos = { x: this.gridPos.x, y: this.gridPos.y - 1, z: this.gridPos.z };
        const rawVal = worldData.get(`${blockBelowPos.x},${blockBelowPos.y},${blockBelowPos.z}`);
        const blockId = this._normalizeBlockVal(rawVal);
        const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
        return blockType && blockType.diggable;
    }

    getRelationshipThresholds() {
        const floor = (typeof window !== 'undefined' && window.affinityFloor !== undefined) ? Number(window.affinityFloor) : 5;
        const acquaintanceRaw = (typeof window !== 'undefined' && window.acquaintanceAffinityThreshold !== undefined) ? Number(window.acquaintanceAffinityThreshold) : 30;
        const allyRaw = (typeof window !== 'undefined' && window.allyAffinityThreshold !== undefined) ? Number(window.allyAffinityThreshold) : 60;
        const bondedRaw = (typeof window !== 'undefined' && window.bondedAffinityThreshold !== undefined) ? Number(window.bondedAffinityThreshold) : 80;
        const acquaintance = Math.max(floor + 1, acquaintanceRaw);
        const ally = Math.max(acquaintance + 1, allyRaw);
        const bonded = Math.max(ally + 1, bondedRaw);
        return { floor, acquaintance, ally, bonded };
    }

    getSupportModelParams() {
        const clampWeight = (value, fallback) => {
            const numeric = Number.isFinite(Number(value)) ? Number(value) : fallback;
            return Math.max(0, Math.min(1, numeric));
        };
        return {
            nearbyRadius: Math.max(1, Math.min(10, Number((typeof window !== 'undefined' && window.nearbySupportRadius !== undefined) ? window.nearbySupportRadius : 4))),
            groupBonus: clampWeight((typeof window !== 'undefined' && window.supportGroupBonus !== undefined) ? window.supportGroupBonus : 0.26, 0.26),
            allyPresenceBonus: clampWeight((typeof window !== 'undefined' && window.supportAllyPresenceBonus !== undefined) ? window.supportAllyPresenceBonus : 0.22, 0.22),
            comfortRecoveryRate: Math.max(0, Math.min(8, Number((typeof window !== 'undefined' && window.supportComfortRecoveryRate !== undefined) ? window.supportComfortRecoveryRate : 3))),
            groupComfortScale: Math.max(0, Math.min(2, Number((typeof window !== 'undefined' && window.supportGroupComfortScale !== undefined) ? window.supportGroupComfortScale : 0.5))),
            nightSafetyAllyBonus: Math.max(0, Math.min(6, Number((typeof window !== 'undefined' && window.supportNightSafetyAllyBonus !== undefined) ? window.supportNightSafetyAllyBonus : 1.5))),
            nightSafetyBondedBonus: Math.max(0, Math.min(8, Number((typeof window !== 'undefined' && window.supportNightSafetyBondedBonus !== undefined) ? window.supportNightSafetyBondedBonus : 3))),
            bondedWeight: clampWeight((typeof window !== 'undefined' && window.supportBondedWeight !== undefined) ? window.supportBondedWeight : 0.24, 0.24),
            allyWeight: clampWeight((typeof window !== 'undefined' && window.supportAllyWeight !== undefined) ? window.supportAllyWeight : 0.12, 0.12),
            nearbyWeight: clampWeight((typeof window !== 'undefined' && window.supportNearbyWeight !== undefined) ? window.supportNearbyWeight : 0.10, 0.10),
            topAffinityWeight: clampWeight((typeof window !== 'undefined' && window.supportTopAffinityWeight !== undefined) ? window.supportTopAffinityWeight : 0.22, 0.22)
        };
    }

    getSocialDecisionParams() {
        const clampNumber = (value, fallback, min = 0, max = 1) => {
            const numeric = Number.isFinite(Number(value)) ? Number(value) : fallback;
            return Math.max(min, Math.min(max, numeric));
        };
        return {
            supportSeekingDrive: clampNumber((typeof window !== 'undefined' && window.supportSeekingDrive !== undefined) ? window.supportSeekingDrive : 0.18, 0.18, 0, 0.6),
            trustedTieBonus: clampNumber((typeof window !== 'undefined' && window.trustedTieBonus !== undefined) ? window.trustedTieBonus : 14, 14, 0, 40),
            socialAnchorBias: clampNumber((typeof window !== 'undefined' && window.socialAnchorBias !== undefined) ? window.socialAnchorBias : 0.28, 0.28, 0, 1)
        };
    }

    getConflictEnvironmentContext(maxDistance = 5) {
        const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0));
        const { floor, ally } = this.getRelationshipThresholds();
        const searchRange = Math.max(2, Number.isFinite(Number(maxDistance)) ? Number(maxDistance) : 5);
        let rivalCount = 0;
        const hostileGroups = new Set();
        let localThreat = 0;

        const nearbyChars = this.getNearbyCharacters(searchRange);
        for (const entry of nearbyChars) {
            const char = entry.char;
            const dist = entry.dist;
            const affinity = Number(this.relationships.get(char.id) || 0);
            const sameGroup = !!this.groupId && !!char.groupId && this.groupId === char.groupId;
            const householdTie = this.isHouseholdTie(char);
            const intergroupRival = !sameGroup && !householdTie && !!this.groupId && !!char.groupId && affinity < Math.max(floor + 8, ally - 10);
            const closeRival = affinity <= floor + 4;
            if (!intergroupRival && !closeRival) continue;
            rivalCount++;
            if (intergroupRival && char.groupId) hostileGroups.add(char.groupId);
            const distanceWeight = 1 - (dist / Math.max(1, searchRange + 1));
            localThreat += (intergroupRival ? 0.24 : 0.12) + Math.max(0.04, distanceWeight * 0.18);
        }

        const districtCtx = this.getDistrictSocialContext ? this.getDistrictSocialContext() : {};
        const uncertaintyShock = clamp01(
            ((typeof this._uncertaintyShock === 'number' ? this._uncertaintyShock : 0.16) * 0.65) +
            (clamp01(districtCtx.uncertaintyLevel ?? 0) * 0.35)
        );

        return {
            rivalCount,
            hostileGroupCount: hostileGroups.size,
            localThreat: Math.round(clamp01(localThreat) * 100) / 100,
            uncertaintyShock: Math.round(uncertaintyShock * 100) / 100,
            conflictBurden: Math.round(clamp01(localThreat + (uncertaintyShock * 0.35) + (clamp01(districtCtx.conflictLevel ?? 0) * 0.35)) * 100) / 100
        };
    }

    // Derived from affinity float — parameterized for experiments.
    getRelationshipClass(otherId) {
        const aff = this.relationships.get(otherId) ?? 0;
        const { floor, acquaintance, ally, bonded } = this.getRelationshipThresholds();
        if (aff >= bonded) return 'bonded';
        if (aff >= ally) return 'ally';
        if (aff >= acquaintance) return 'acquaintance';
        if (aff > floor + 3) return 'stranger';
        return 'rival';
    }

    getRelationshipSnapshot(limit = 5) {
        const { aliveById } = Character.getLiveCharacterRuntime();
        const ties = this.relationships instanceof Map
            ? Array.from(this.relationships.entries())
                .map(([otherId, rawAffinity]) => {
                    const other = aliveById.get(String(otherId));
                    if (!other?.gridPos) return null;
                    const affinity = Number(rawAffinity || 0);
                    const relationshipClass = this.getRelationshipClass(otherId);
                    const distance = Math.abs(this.gridPos.x - other.gridPos.x) + Math.abs(this.gridPos.y - other.gridPos.y) + Math.abs(this.gridPos.z - other.gridPos.z);
                    return {
                        other,
                        otherId,
                        affinity,
                        relationshipClass,
                        distance,
                        isNearbySupport: false,
                        inSameGroup: !!this.groupId && !!other.groupId && this.groupId === other.groupId
                    };
                })
                .filter(Boolean)
                .sort((a, b) => (b.affinity - a.affinity) || (a.distance - b.distance))
            : [];

        const { nearbyRadius, groupBonus, allyPresenceBonus, bondedWeight, allyWeight, nearbyWeight, topAffinityWeight } = this.getSupportModelParams();
        ties.forEach(t => {
            t.isNearbySupport = t.distance <= nearbyRadius && (t.relationshipClass === 'bonded' || t.relationshipClass === 'ally');
        });
        const bondedCount = ties.filter(t => t.relationshipClass === 'bonded').length;
        const allyCount = ties.filter(t => t.relationshipClass === 'ally').length;
        const nearbySupport = ties.filter(t => t.distance <= nearbyRadius && (t.relationshipClass === 'bonded' || t.relationshipClass === 'ally')).length;
        const hasStrongTie = ties.some(t => t.relationshipClass === 'bonded' || t.relationshipClass === 'ally');
        const supportScore = Math.max(0, Math.min(1,
            (bondedCount * bondedWeight) +
            (allyCount * allyWeight) +
            (nearbySupport * nearbyWeight) +
            (this.groupId ? groupBonus : 0) +
            (hasStrongTie ? allyPresenceBonus : 0) +
            (ties.length > 0 ? Math.min(topAffinityWeight, (ties[0].affinity / 100) * topAffinityWeight) : 0)
        ));

        return {
            networkSize: ties.length,
            bondedCount,
            allyCount,
            nearbySupport,
            supportRadius: nearbyRadius,
            supportScore: Math.round(supportScore * 100) / 100,
            ties: ties.slice(0, Math.max(1, Number(limit) || 5))
        };
    }

    getEffectiveLifespan() {
        const baseLifespan = (typeof window !== 'undefined' && window.characterLifespan !== undefined)
            ? Number(window.characterLifespan) : 240;
        return Math.max(60, baseLifespan * (this._lifespanMultiplier || 1.0));
    }

    getLifeRatio() {
        const effectiveLifespan = this.getEffectiveLifespan();
        return Math.max(0, Math.min(1.5, Number(this.age || 0) / Math.max(1, effectiveLifespan)));
    }

    getLifeStage() {
        const lifeRatio = this.getLifeRatio();
        const minAgeRatio = (typeof window !== 'undefined' && window.minReproductionAgeRatio !== undefined)
            ? Number(window.minReproductionAgeRatio) : 0.2;
        const maturityAge = (typeof window !== 'undefined' && window.childMaturitySeconds !== undefined)
            ? Number(window.childMaturitySeconds) : (this.maturityAge || 60);
        const childMax = Math.max(0.12, Math.min(0.22, minAgeRatio));
        const youngByAge = Number(this.age || 0) < Math.max(1, maturityAge);
        if (youngByAge || lifeRatio < childMax) return 'child';
        if (lifeRatio < 0.38) return 'young';
        if (lifeRatio < 0.72) return 'adult';
        return 'elder';
    }

    getAgingProfile() {
        const lifeRatio = this.getLifeRatio();
        const stage = this.getLifeStage();
        const late = Math.max(0, Math.min(1, (lifeRatio - 0.65) / 0.35));
        const smoothLate = late * late * (3 - 2 * late);

        const stageBase = {
            child: { mobilityMul: 0.88, exploreMul: 0.92, socialMul: 1.12, workMul: 0.55, restThresholdBonus: 4, fertilityBase: 0.0 },
            young: { mobilityMul: 1.08, exploreMul: 1.12, socialMul: 1.06, workMul: 0.96, restThresholdBonus: -2, fertilityBase: 1.05 },
            adult: { mobilityMul: 1.00, exploreMul: 0.98, socialMul: 1.00, workMul: 1.08, restThresholdBonus: 0, fertilityBase: 1.00 },
            elder: { mobilityMul: 0.94, exploreMul: 0.88, socialMul: 0.96, workMul: 0.78, restThresholdBonus: 10, fertilityBase: 0.55 }
        }[stage] || { mobilityMul: 1.0, exploreMul: 1.0, socialMul: 1.0, workMul: 1.0, restThresholdBonus: 0, fertilityBase: 1.0 };

        const lateMobility = 1.0 - (0.22 * smoothLate);
        const lateExplore = 1.0 - (0.40 * smoothLate);
        const lateFertility = lifeRatio <= 0.55 ? 1.0 : Math.max(0, 1.0 - ((lifeRatio - 0.55) / 0.35));

        return {
            stage,
            lifeRatio,
            mobilityMul: stageBase.mobilityMul * lateMobility,
            exploreMul: stageBase.exploreMul * lateExplore,
            socialMul: stageBase.socialMul,
            workMul: stageBase.workMul,
            restThresholdBonus: stageBase.restThresholdBonus,
            // Soft demographic weighting: no rigid scripting except the child reproduction gate.
            fertilityMul: stageBase.fertilityBase * lateFertility
        };
    }

    // --- Learning logic (bak_game.js準拠) ---
    learn(outcome) {
        const clampTrait = (v) => Math.max(0.3, Math.min(1.7, v));
        const clampBias = (v) => Math.max(-1.0, Math.min(1.0, v));
        const adapt = this.adaptiveTendencies || (this.adaptiveTendencies = { forage: 0, rest: 0, social: 0, explore: 0 });

        if (outcome.type === 'SAFETY_DECREASE') {
            this.personality.bravery = clampTrait(this.personality.bravery - 0.04);
            adapt.explore = clampBias(adapt.explore - 0.04);
        }
        else if (outcome.type === 'ATE_FOOD') {
            this.personality.resourcefulness = clampTrait(this.personality.resourcefulness + 0.015);
            if (outcome.inDanger) this.personality.bravery = clampTrait(this.personality.bravery + 0.05);
            adapt.forage = clampBias(adapt.forage - 0.08);
            adapt.explore = clampBias(adapt.explore + 0.02);
        }
        else if (outcome.type === 'BUILT_HOME') {
            this.personality.diligence = clampTrait(this.personality.diligence + 0.05);
            adapt.rest = clampBias(adapt.rest + 0.02);
        }
        else if (outcome.type === 'FOUND_SHELTER') {
            this.personality.diligence = clampTrait(this.personality.diligence + 0.02);
            this.personality.resilience = clampTrait(this.personality.resilience + 0.015);
            adapt.rest = clampBias(adapt.rest - 0.06);
        }
        else if (outcome.type === 'HUNGER_STRESS') {
            this.personality.resourcefulness = clampTrait(this.personality.resourcefulness + 0.01);
            this.personality.curiosity = clampTrait(this.personality.curiosity - 0.006);
            adapt.forage = clampBias(adapt.forage + 0.08);
            adapt.explore = clampBias(adapt.explore - 0.05);
            adapt.social = clampBias(adapt.social - 0.02);
        }
        else if (outcome.type === 'ENERGY_STRESS') {
            this.personality.resilience = clampTrait(this.personality.resilience + 0.01);
            this.personality.curiosity = clampTrait(this.personality.curiosity - 0.004);
            adapt.rest = clampBias(adapt.rest + 0.08);
            adapt.explore = clampBias(adapt.explore - 0.04);
        }
        else if (outcome.type === 'SOCIAL_SUCCESS') {
            this.personality.sociality = clampTrait(this.personality.sociality + 0.01);
            adapt.social = clampBias(adapt.social + 0.06);
        }
        else if (outcome.type === 'EXPLORE_SUCCESS') {
            adapt.explore = clampBias(adapt.explore + 0.03);
        }

        // Decay is now dt-scaled in _tickCulturalDrift() so active districts,
        // hidden low-fidelity districts, and headless ticks forget at identical
        // per-sim-second rates.
        this.updateColorFromPersonality();
    }

    // E1 (Local Social Imitation & Cultural Habit Drift):
    // Runs on accumulated sim-time so active districts (16ms), low-fidelity
    // hidden districts (0.45s/1.1s), and headless ticks (0.25s) imitate and
    // decay at identical per-sim-second rates. Uses existing per-tick
    // Character.getLiveCharacterRuntime().spatialBuckets for O(1) neighbor lookup.
    // Structural constants (Hardcode Policy):
    //   CULTURE_TICK_INTERVAL = 1.0s (amortizes neighbor bucket scan to <=1 Hz/char)
    //   CULTURE_DT_CAP = 5.0s (prevents tab-resume delta spike from zeroing habits)
    //   IMITATION_RADIUS = 6 tiles (local visual/social neighborhood horizon)
    //   IMITATION_BASE_STEP = 0.14 (gradual per-event cultural nudge, bounded [0.02, 0.28])
    _tickCulturalDrift(deltaTime) {
        if (this.state === 'dead' || !this.adaptiveTendencies) return;
        this._cultureTick = (this._cultureTick || 0) + deltaTime;
        if (this._cultureTick < 1.0) return;
        const dt = Math.min(this._cultureTick, 5.0);
        this._cultureTick = 0;

        const adapt = this.adaptiveTendencies;
        const clampBias = (v) => Math.max(-1.0, Math.min(1.0, v));

        const decayRaw = (typeof window !== 'undefined' && window.habitDecayRate !== undefined)
            ? Number(window.habitDecayRate) : 0.008;
        const habitDecayRate = Number.isFinite(decayRaw) ? Math.max(0, decayRaw) : 0.008;
        if (habitDecayRate > 0) {
            const decayFactor = Math.exp(-habitDecayRate * dt);
            adapt.forage *= decayFactor;
            adapt.rest *= decayFactor;
            adapt.social *= decayFactor;
            adapt.explore *= decayFactor;
        }

        const imRateRaw = (typeof window !== 'undefined' && window.habitImitationRate !== undefined)
            ? Number(window.habitImitationRate) : 0.06;
        const habitImitationRate = Number.isFinite(imRateRaw) ? Math.max(0, imRateRaw) : 0.06;
        if (habitImitationRate <= 0 || !this.gridPos) return;

        const triggerProb = 1 - Math.exp(-habitImitationRate * dt);
        if (Math.random() >= triggerProb) return;

        const runtime = Character.getLiveCharacterRuntime();
        if (!runtime?.spatialBuckets) return;

        const IMITATION_RADIUS = 6;
        const bx0 = Math.floor(this.gridPos.x / 4);
        const by0 = Math.floor(this.gridPos.y / 2);
        const bz0 = Math.floor(this.gridPos.z / 4);
        const acqTh = (typeof window !== 'undefined' && Number.isFinite(Number(window.acquaintanceAffinityThreshold)))
            ? Number(window.acquaintanceAffinityThreshold) : 30;
        const minFam = Math.max(10, acqTh - 5);

        const candidates = [];
        let weightSum = 0;
        for (let dx = -2; dx <= 2; dx++) {
            for (let dz = -2; dz <= 2; dz++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const bucket = runtime.spatialBuckets.get(`${bx0 + dx},${by0 + dy},${bz0 + dz}`);
                    if (!bucket) continue;
                    for (let i = 0; i < bucket.length; i++) {
                        const other = bucket[i];
                        if (!other || other.id === this.id || other.state === 'dead') continue;
                        if (!other.gridPos || !other.adaptiveTendencies) continue;
                        const dist = Math.abs(this.gridPos.x - other.gridPos.x)
                            + Math.abs(this.gridPos.z - other.gridPos.z);
                        if (dist > IMITATION_RADIUS) continue;
                        const aff = this.relationships?.get(other.id) ?? 0;
                        const sameGroup = !!(this.groupId && other.groupId && this.groupId === other.groupId);
                        const householdTie = !!(this.isHouseholdTie && this.isHouseholdTie(other));
                        if (!sameGroup && !householdTie && aff < minFam) continue;

                        const famWeight = 0.4 + Math.min(1.2, (aff / 100) * 1.2)
                            + (sameGroup ? 0.45 : 0) + (householdTie ? 0.35 : 0);
                        const otherHunger = Number(other.needs?.hunger ?? 50);
                        const otherEnergy = Number(other.needs?.energy ?? 50);
                        const viability = Math.max(0.15, Math.min(1.15, ((otherHunger + otherEnergy) / 200) + (other.homePosition ? 0.15 : 0)));
                        const w = famWeight * viability;
                        candidates.push({ other, viability, w });
                        weightSum += w;
                    }
                }
            }
        }
        if (!(weightSum > 0) || candidates.length === 0) return;

        let roll = Math.random() * weightSum;
        let chosen = candidates[candidates.length - 1];
        for (let i = 0; i < candidates.length; i++) {
            roll -= candidates[i].w;
            if (roll <= 0) { chosen = candidates[i]; break; }
        }

        const curiosity = Number(this.personality?.curiosity ?? 1.0);
        const sociality = Number(this.personality?.sociality ?? 1.0);
        const IMITATION_BASE_STEP = 0.14;
        const step = Math.max(0.02, Math.min(0.28,
            IMITATION_BASE_STEP * (0.45 + 0.35 * curiosity + 0.35 * sociality) * (0.6 + 0.4 * chosen.viability)
        ));
        const src = chosen.other.adaptiveTendencies;
        adapt.forage  = clampBias(adapt.forage  + (src.forage  - adapt.forage)  * step);
        adapt.rest    = clampBias(adapt.rest    + (src.rest    - adapt.rest)    * step);
        adapt.social  = clampBias(adapt.social  + (src.social  - adapt.social)  * step);
        adapt.explore = clampBias(adapt.explore + (src.explore - adapt.explore) * step);
        this._habitImitations = (this._habitImitations || 0) + 1;
    }

    // Derives an emergent building style ('social' | 'forage' | 'explore' | 'rest')
    // from the local neighborhood's cultural blend (builder + nearby familiar
    // neighbors within radius 8) relative to the colony baseline at build time.
    // Structural constants (Hardcode Policy):
    //   NEIGHBOR_BLEND_RADIUS = 8 tiles (village-cluster architectural echo)
    //   VAR_FLOOR = 0.0025 (0.05^2 variance floor preventing near-zero noise spikes
    //     while preserving sensitivity on tighter axes like forage)
    //   Z_CLAMP = 1.5 (prevents a single transient post-labor/youth offset from
    //     overwhelming genuine multi-axis neighborhood culture)
    //   TRAIT_BLEND_WEIGHT = 0.25 (gentle colony-centered neighborhood trait tie-break
    //     so early pioneer houses reflect local disposition without fixed-anchor bias)
    _deriveCulturalBuildingStyle(pos) {
        const hasFreshPreBuild = !!(this._preBuildHabits && Number.isFinite(this._preBuildHabitsAt) && (worldTime - this._preBuildHabitsAt) <= 25);
        const adapt = hasFreshPreBuild ? this._preBuildHabits : (this.adaptiveTendencies || { forage: 0, rest: 0, social: 0, explore: 0 });
        const pSelf = this.personality || {};
        const energyEmergency = (typeof window !== 'undefined' && Number.isFinite(Number(window.energyEmergencyThreshold)))
            ? Number(window.energyEmergencyThreshold) : 32;
        const builderFatigued = !hasFreshPreBuild && (Number(this.needs?.energy ?? 100) <= energyEmergency + 12);

        const neighborHabitSum = { forage: 0, rest: 0, social: 0, explore: 0 };
        const neighborTraitSum = { social: 0, forage: 0, explore: 0, rest: 0 };
        let neighborCount = 0;

        const runtime = Character.getLiveCharacterRuntime();
        if (runtime?.spatialBuckets && pos) {
            const NEIGHBOR_BLEND_RADIUS = 8;
            const bx0 = Math.floor(pos.x / 4);
            const by0 = Math.floor(pos.y / 2);
            const bz0 = Math.floor(pos.z / 4);
            const acqTh = (typeof window !== 'undefined' && Number.isFinite(Number(window.acquaintanceAffinityThreshold)))
                ? Number(window.acquaintanceAffinityThreshold) : 30;
            const minFam = Math.max(10, acqTh - 5);
            for (let dx = -2; dx <= 2; dx++) {
                for (let dz = -2; dz <= 2; dz++) {
                    for (let dy = -1; dy <= 1; dy++) {
                        const bucket = runtime.spatialBuckets.get(`${bx0 + dx},${by0 + dy},${bz0 + dz}`);
                        if (!bucket) continue;
                        for (let i = 0; i < bucket.length; i++) {
                            const other = bucket[i];
                            if (!other || other.id === this.id || other.state === 'dead') continue;
                            if (!other.gridPos || !other.adaptiveTendencies) continue;
                            const dist = Math.abs(pos.x - other.gridPos.x) + Math.abs(pos.z - other.gridPos.z);
                            if (dist > NEIGHBOR_BLEND_RADIUS) continue;
                            const aff = this.relationships?.get(other.id) ?? 0;
                            const sameGroup = !!(this.groupId && other.groupId && this.groupId === other.groupId);
                            if (!sameGroup && aff < minFam) continue;
                            neighborHabitSum.forage  += Number(other.adaptiveTendencies.forage)  || 0;
                            neighborHabitSum.rest    += Number(other.adaptiveTendencies.rest)    || 0;
                            neighborHabitSum.social  += Number(other.adaptiveTendencies.social)  || 0;
                            neighborHabitSum.explore += Number(other.adaptiveTendencies.explore) || 0;
                            const po = other.personality || {};
                            neighborTraitSum.social  += Number(po.sociality       ?? 0.65);
                            neighborTraitSum.forage  += Number(po.resourcefulness ?? 0.65);
                            neighborTraitSum.explore += Number(po.curiosity       ?? 0.65);
                            neighborTraitSum.rest    += Number(po.resilience      ?? 0.65);
                            neighborCount += 1;
                        }
                    }
                }
            }
        }

        // W1: if builder lacks a calm pre-labor snapshot and is acutely fatigued from
        // heavy labor, defer habit blend to calm local neighbors when available so
        // transient ENERGY_STRESS does not misclassify the neighborhood as 'rest'.
        const includeBuilderHabits = !builderFatigued || neighborCount === 0;
        const habitDenom = neighborCount + (includeBuilderHabits ? 1 : 0);
        const cultureSnapshot = {
            forage:  Math.round(((neighborHabitSum.forage  + (includeBuilderHabits ? (Number(adapt.forage)  || 0) : 0)) / habitDenom) * 1000) / 1000,
            rest:    Math.round(((neighborHabitSum.rest    + (includeBuilderHabits ? (Number(adapt.rest)    || 0) : 0)) / habitDenom) * 1000) / 1000,
            social:  Math.round(((neighborHabitSum.social  + (includeBuilderHabits ? (Number(adapt.social)  || 0) : 0)) / habitDenom) * 1000) / 1000,
            explore: Math.round(((neighborHabitSum.explore + (includeBuilderHabits ? (Number(adapt.explore) || 0) : 0)) / habitDenom) * 1000) / 1000,
        };
        const memberCount = neighborCount + 1;
        const traitSum = {
            social:  neighborTraitSum.social  + Number(pSelf.sociality       ?? 0.65),
            forage:  neighborTraitSum.forage  + Number(pSelf.resourcefulness ?? 0.65),
            explore: neighborTraitSum.explore + Number(pSelf.curiosity       ?? 0.65),
            rest:    neighborTraitSum.rest    + Number(pSelf.resilience      ?? 0.65),
        };

        // Compare local neighborhood habits AND traits symmetrically against the
        // current living colony mean & spread (stabilized by VAR_FLOOR and ±Z_CLAMP)
        // so neither learn() axis offsets nor drifting trait means (e.g., resilience
        // rising above 0.95 via FOUND_SHELTER) introduce any fixed-anchor bias.
        const aliveList = runtime?.alive || [];
        const worldMean = { forage: 0, rest: 0, social: 0, explore: 0 };
        const worldVar  = { forage: 0, rest: 0, social: 0, explore: 0 };
        const worldTraitMean = { social: 0, forage: 0, explore: 0, rest: 0 };
        const worldTraitVar  = { social: 0, forage: 0, explore: 0, rest: 0 };
        let wCnt = 0;
        for (let i = 0; i < aliveList.length; i++) {
            const c = aliveList[i];
            const h = c?.adaptiveTendencies;
            if (!h) continue;
            const pc = c.personality || {};
            worldMean.forage  += Number(h.forage)  || 0;
            worldMean.rest    += Number(h.rest)    || 0;
            worldMean.social  += Number(h.social)  || 0;
            worldMean.explore += Number(h.explore) || 0;
            worldTraitMean.social  += Number(pc.sociality       ?? 0.65);
            worldTraitMean.forage  += Number(pc.resourcefulness ?? 0.65);
            worldTraitMean.explore += Number(pc.curiosity       ?? 0.65);
            worldTraitMean.rest    += Number(pc.resilience      ?? 0.65);
            wCnt += 1;
        }
        if (wCnt > 0) {
            worldMean.forage  /= wCnt;
            worldMean.rest    /= wCnt;
            worldMean.social  /= wCnt;
            worldMean.explore /= wCnt;
            worldTraitMean.social  /= wCnt;
            worldTraitMean.forage  /= wCnt;
            worldTraitMean.explore /= wCnt;
            worldTraitMean.rest    /= wCnt;
            for (let i = 0; i < aliveList.length; i++) {
                const c = aliveList[i];
                const h = c?.adaptiveTendencies;
                if (!h) continue;
                const pc = c.personality || {};
                const df = (Number(h.forage)  || 0) - worldMean.forage;
                const dr = (Number(h.rest)    || 0) - worldMean.rest;
                const ds = (Number(h.social)  || 0) - worldMean.social;
                const de = (Number(h.explore) || 0) - worldMean.explore;
                worldVar.forage  += df * df;
                worldVar.rest    += dr * dr;
                worldVar.social  += ds * ds;
                worldVar.explore += de * de;
                const ts = Number(pc.sociality       ?? 0.65) - worldTraitMean.social;
                const tf = Number(pc.resourcefulness ?? 0.65) - worldTraitMean.forage;
                const te = Number(pc.curiosity       ?? 0.65) - worldTraitMean.explore;
                const tr = Number(pc.resilience      ?? 0.65) - worldTraitMean.rest;
                worldTraitVar.social  += ts * ts;
                worldTraitVar.forage  += tf * tf;
                worldTraitVar.explore += te * te;
                worldTraitVar.rest    += tr * tr;
            }
            worldVar.forage  /= wCnt;
            worldVar.rest    /= wCnt;
            worldVar.social  /= wCnt;
            worldVar.explore /= wCnt;
            worldTraitVar.social  /= wCnt;
            worldTraitVar.forage  /= wCnt;
            worldTraitVar.explore /= wCnt;
            worldTraitVar.rest    /= wCnt;
        }

        const VAR_FLOOR = 0.0025;
        const Z_CLAMP = 1.5;
        const TRAIT_BLEND_WEIGHT = 0.25;
        const clampZ = (z) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
        const normHabit = (k) => clampZ((cultureSnapshot[k] - worldMean[k]) / Math.sqrt(worldVar[k] + VAR_FLOOR));
        const normTrait = (k) => wCnt > 0
            ? clampZ(((traitSum[k] / memberCount) - worldTraitMean[k]) / Math.sqrt(worldTraitVar[k] + VAR_FLOOR))
            : 0;
        const scores = {
            social:  normHabit('social')  + normTrait('social')  * TRAIT_BLEND_WEIGHT,
            forage:  normHabit('forage')  + normTrait('forage')  * TRAIT_BLEND_WEIGHT,
            explore: normHabit('explore') + normTrait('explore') * TRAIT_BLEND_WEIGHT,
            rest:    normHabit('rest')    + normTrait('rest')    * TRAIT_BLEND_WEIGHT,
        };
        let style = 'social';
        let best = -Infinity;
        for (const [k, v] of Object.entries(scores)) {
            if (v > best) { best = v; style = k; }
        }
        return { style, cultureSnapshot };
    }

    // Step 2: Emergent Tended Farmland / Garden Plot.
    // Arises organically when a foraging character eats inside a settled
    // neighborhood (>= 2 houses within radius 8) with local forage culture or
    // food demand — zero scripted quotas or tribes.
    // Structural constants (Hardcode Policy):
    //   SETTLEMENT_RADIUS = 8 tiles (matches getLocalBuildingCultureSummary)
    //   MIN_SETTLEMENT_HOUSES = 2 (requires a genuine village cluster)
    //   MIN_STRUCTURE_SPACING = 4 / SAME_TYPE_RADIUS = 7 (natural spacing)
    //   FORAGE_SIGNAL_GATE = adapt.forage > -0.06 || hunger < 72 (prevents idle spam in surplus)
    //   PROB_WEIGHTS = base * (0.65 + forageShare * 1.1 + posForage * 0.8), capped at 0.85
    _tryEmergeFarmland(originPos = this.gridPos) {
        if (!originPos || this.state === 'dead') return null;
        const baseRaw = (typeof window !== 'undefined' && window.farmlandEmergenceChance !== undefined)
            ? Number(window.farmlandEmergenceChance) : 0.18;
        const baseChance = Number.isFinite(baseRaw) ? Math.max(0, Math.min(1, baseRaw)) : 0.18;
        if (baseChance <= 0) return null;

        const summary = getLocalBuildingCultureSummary(originPos.x, originPos.z, 8);
        if (!summary || summary.total < 2) return null;

        const adapt = this.adaptiveTendencies || {};
        const forageShare = summary.byStyle.forage / summary.total;
        const hasForageSignal = summary.byStyle.forage >= 1
            || (Number(adapt.forage) || 0) > -0.06
            || (Number(this.needs?.hunger) || 100) < 72;
        if (!hasForageSignal) return null;

        const prob = Math.min(0.85, baseChance * (0.65 + forageShare * 1.1 + Math.max(0, Number(adapt.forage) || 0) * 0.8));
        if (Math.random() >= prob) return null;

        const spot = findFunctionalStructureSpot(originPos, 'farmland', { minSpacing: 4, sameTypeRadius: 7 });
        if (!spot) return null;

        const rec = registerFunctionalStructure(spot.x, spot.y, spot.z, {
            type: 'farmland',
            founderId: this.id,
            localStyle: summary.dominantStyle,
            districtIndex: typeof getDistrictIndexForPosition === 'function' ? getDistrictIndexForPosition(spot) : 0,
            builtAt: worldTime,
        });
        this.showActionIcon('🌱', 1.6);
        return rec;
    }

    // Step 2: Emergent Craft Workshop / Timber Bench.
    // Arises organically when building, woodcutting, or tool-crafting inside a
    // settled neighborhood (>= 2 houses within radius 8).
    // Structural constants (Hardcode Policy):
    //   SETTLEMENT_RADIUS = 8 / MIN_SETTLEMENT_HOUSES = 2
    //   MIN_STRUCTURE_SPACING = 4 / SAME_TYPE_RADIUS = 9
    //   PROB_WEIGHTS = base * (0.65 + craftCultureShare * 0.9 + toolBonus 0.35), capped at 0.85
    _tryEmergeWorkshop(originPos = this.gridPos) {
        if (!originPos || this.state === 'dead') return null;
        const baseRaw = (typeof window !== 'undefined' && window.workshopEmergenceChance !== undefined)
            ? Number(window.workshopEmergenceChance) : 0.22;
        const baseChance = Number.isFinite(baseRaw) ? Math.max(0, Math.min(1, baseRaw)) : 0.22;
        if (baseChance <= 0) return null;

        const summary = getLocalBuildingCultureSummary(originPos.x, originPos.z, 8);
        if (!summary || summary.total < 2) return null;

        const craftCultureShare = (summary.byStyle.explore + summary.byStyle.forage) / summary.total;
        const hasTool = Array.isArray(this.inventory) && this.inventory.includes('STONE_TOOL');
        const prob = Math.min(0.85, baseChance * (0.65 + craftCultureShare * 0.9 + (hasTool ? 0.35 : 0)));
        if (Math.random() >= prob) return null;

        const spot = findFunctionalStructureSpot(originPos, 'workshop', { minSpacing: 4, sameTypeRadius: 9 });
        if (!spot) return null;

        const rec = registerFunctionalStructure(spot.x, spot.y, spot.z, {
            type: 'workshop',
            founderId: this.id,
            localStyle: summary.dominantStyle,
            districtIndex: typeof getDistrictIndexForPosition === 'function' ? getDistrictIndexForPosition(spot) : 0,
            builtAt: worldTime,
        });
        this.showActionIcon('🛠️', 1.6);
        return rec;
    }

    // 周囲に壁を作るスポットを探す（空気の場所のみ）
    findWallSpots() {
        const spots = [];
        const directions = [
            {dx:1, dz:0}, {dx:-1, dz:0}, {dx:0, dz:1}, {dx:0, dz:-1}
        ];
        for (const dir of directions) {
            const x = this.gridPos.x + dir.dx;
            const z = this.gridPos.z + dir.dz;
            const y = this.gridPos.y;
            const key = `${x},${y},${z}`;
            if (!worldData.has(key)) {
                spots.push({x, y, z});
            }
        }
        return spots;
    }

    // mood is derived from state + needs — no stored field needed
    get mood() {
        if (this.state === 'dead')         return 'dead';
        if (this.state === 'resting')      return 'tired';
        if (this.state === 'socializing' && this.needs.social > 80) return 'happy';
        if (this.needs.hunger < 20)        return 'hungry';
        if (this.needs.safety < 20)        return 'scared';
        if (this.needs.energy < 20)        return 'tired';
        if (this.needs.social < 20)        return 'lonely';
        if (this.state === 'meeting')      return 'excited';
        if (this.state === 'confused')     return 'confused';
        return 'neutral';
    }

    get currentAction() {
        if (this.action && this.action.type) return this.action.type;
        return '-';
    }

    getDistrictSocialContext() {
        const fallback = {
            index: this.districtIndex ?? 0,
            foodPressure: 0,
            housingPressure: 0,
            timeStress: 0,
            supportAccess: 0,
            relationshipStability: 0,
            conflictLevel: 0,
            uncertaintyLevel: 0,
            socialPressure: 0
        };
        try {
            if (typeof window !== 'undefined' && typeof window.getDistrictSocialContextForPosition === 'function') {
                return {
                    ...fallback,
                    ...(window.getDistrictSocialContextForPosition(this.gridPos) || {})
                };
            }
        } catch (e) {
            // ignore helper lookup issues
        }
        return fallback;
    }

    getReproductionModelParams() {
        const getNum = (key, fallback, min = 0, max = 1) => {
            const raw = (typeof window !== 'undefined' && window[key] !== undefined) ? Number(window[key]) : fallback;
            const numeric = Number.isFinite(raw) ? raw : fallback;
            return Math.max(min, Math.min(max, numeric));
        };
        return {
            readinessThreshold: getNum('reproductionReadinessThreshold', 0.52, 0, 1),
            anxietyCohesionBonus: getNum('reproductionAnxietyCohesionBonus', 0.08, 0, 0.4),
            pressurePenalty: getNum('reproductionPressurePenalty', 0.18, 0, 0.6)
        };
    }

    getReproductionReadiness(partner) {
        const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0));
        // Broad bell-shaped fertility timing keeps births concentrated in a plausible
        // young-adult window without turning reproduction into a hard scripted phase.
        const bell01 = (value, center = 0.38, width = 0.18) => {
            const z = (Number(value || 0) - center) / Math.max(0.01, width);
            return clamp01(Math.exp(-0.5 * z * z));
        };
        const ctx = this.getDistrictSocialContext();
        const params = this.getReproductionModelParams();
        const affinity = Number(this.relationships.get(partner?.id) || 0);
        const thresholds = (typeof this.getRelationshipThresholds === 'function')
            ? this.getRelationshipThresholds()
            : { ally: 60, bonded: 78 };
        const networkSnapshot = (typeof this.getRelationshipSnapshot === 'function')
            ? this.getRelationshipSnapshot(6)
            : null;

        const bondStrength = clamp01(affinity / 100);
        const support = clamp01(ctx.supportAccess ?? ctx.supportDensity ?? 0);
        const stability = clamp01(ctx.relationshipStability ?? 0);
        const foodPressure = clamp01(ctx.foodPressure ?? 0);
        const housingPressure = clamp01(ctx.housingPressure ?? 0);
        const timeStress = clamp01(ctx.timeStress ?? 0);
        const socialPressure = clamp01(ctx.socialPressure ?? 0);
        const conflictLevel = clamp01(ctx.conflictLevel ?? 0);
        const uncertaintyLevel = clamp01(ctx.uncertaintyLevel ?? 0);
        const nearbySupport = clamp01(networkSnapshot?.supportScore ?? 0);
        const chars = (typeof window !== 'undefined' && window.characters) ? window.characters : (typeof characters !== 'undefined' ? characters : []);
        const conflictCtx = this.getConflictEnvironmentContext ? this.getConflictEnvironmentContext(6) : { localThreat: 0, uncertaintyShock: 0, conflictBurden: 0 };
        const conflictBurden = clamp01(((conflictLevel * 0.40) + (uncertaintyLevel * 0.20) + (clamp01(conflictCtx.conflictBurden ?? 0) * 0.40)));

        const pairBond = clamp01(
            (bondStrength * 0.68) +
            (affinity >= thresholds.ally ? 0.14 : 0) +
            (affinity >= thresholds.bonded ? 0.18 : 0) +
            ((partner && this._lovePartnerId === partner.id) ? 0.06 : 0)
        );

        const localSupport = clamp01(
            (support * 0.48) +
            (nearbySupport * 0.24) +
            (stability * 0.13) +
            (this.homePosition ? 0.05 : 0) +
            (partner?.homePosition ? 0.05 : 0) +
            ((1 - conflictBurden) * 0.05)
        );

        // Health condition folds the 2026-04-25 biology layer (disease, fat reserve) into the
        // readiness model instead of leaving it as a parallel, unconnected system.
        const fatReserveCapForHealth = (typeof window !== 'undefined' && window.fatReserveCap !== undefined) ? Number(window.fatReserveCap) : 50;
        const healthCondition = (char) => clamp01(
            (char?._diseaseState === 'infected' ? 0.4 : 1.0) * 0.7 +
            clamp01(Number(char?.fatReserve || 0) / fatReserveCapForHealth) * 0.3
        );
        const selfNeedMargin = clamp01(
            (Number(this.needs?.hunger || 0) / 100) * 0.30 +
            (Number(this.needs?.energy || 0) / 100) * 0.30 +
            (Number(this.needs?.safety || 0) / 100) * 0.25 +
            healthCondition(this) * 0.15
        );
        const partnerNeedMargin = clamp01(
            (Number(partner?.needs?.hunger || 0) / 100) * 0.30 +
            (Number(partner?.needs?.energy || 0) / 100) * 0.30 +
            (Number(partner?.needs?.safety || 0) / 100) * 0.25 +
            healthCondition(partner) * 0.15
        );

        const uniqueDependentChildren = new Set([
            ...(Array.isArray(this.children) ? this.children : []),
            ...(Array.isArray(partner?.children) ? partner.children : [])
        ]);
        let dependentChildCount = 0;
        for (const childId of uniqueDependentChildren) {
            const child = chars.find(c => c && c.id === childId && c.state !== 'dead');
            if (!child) continue;
            const stage = child.getLifeStage ? child.getLifeStage() : (child.isChild ? 'child' : 'adult');
            if (stage === 'child' || stage === 'young') dependentChildCount++;
        }

        const selfLifeRatio = this.getLifeRatio ? this.getLifeRatio() : 0;
        const partnerLifeRatio = partner?.getLifeRatio ? partner.getLifeRatio() : selfLifeRatio;
        const reproductiveTiming = clamp01((bell01(selfLifeRatio) + bell01(partnerLifeRatio)) / 2);

        let workingAdultCount = 0;
        let elderCount = 0;
        for (const char of chars) {
            if (!char || char.state === 'dead') continue;
            const sameHousehold = this.isHouseholdTie?.(char) || partner?.isHouseholdTie?.(char);
            const sameGroup = (!!this.groupId && char.groupId === this.groupId) || (!!partner?.groupId && char.groupId === partner.groupId);
            if (!sameHousehold && !sameGroup) continue;
            const stage = char.getLifeStage ? char.getLifeStage() : (char.isChild ? 'child' : 'adult');
            if (stage === 'young' || stage === 'adult') workingAdultCount++;
            if (stage === 'elder') elderCount++;
        }

        const elderLoad = clamp01((elderCount * 0.22) / Math.max(1, workingAdultCount || 1));
        const clusterScale = clamp01(Math.max(0, workingAdultCount - 5) / 8);
        const crowdingPressure = clamp01(Math.max(0, ((workingAdultCount + dependentChildCount) - 5) / 8));
        const rivalryPressure = clamp01(
            ((conflictCtx.rivalCount || 0) * 0.07) +
            ((conflictCtx.hostileGroupCount || 0) * 0.10) +
            (conflictLevel * 0.20)
        );
        const careLoad = clamp01(Math.max(0,
            (dependentChildCount * 0.24) +
            (elderLoad * 0.18) +
            (crowdingPressure * 0.20) +
            (clusterScale * 0.10) +
            (rivalryPressure * 0.08) -
            (localSupport * 0.30) -
            (support * 0.12)
        ));

        const livelihoodViability = clamp01(
            ((1 - foodPressure) * 0.23) +
            ((1 - housingPressure) * 0.20) +
            ((1 - timeStress) * 0.15) +
            (selfNeedMargin * 0.15) +
            (partnerNeedMargin * 0.15) +
            ((1 - careLoad) * 0.07) +
            (reproductiveTiming * 0.05)
        );

        const settlementMomentum = clamp01(
            (localSupport * 0.40) +
            (stability * 0.16) +
            (pairBond * 0.18) +
            (reproductiveTiming * 0.18) -
            (elderLoad * 0.14) -
            (clusterScale * 0.10) -
            (crowdingPressure * 0.12) -
            (rivalryPressure * 0.08) -
            (conflictBurden * 0.08) -
            (uncertaintyLevel * 0.04)
        );

        const moderateThreatCohesion = clamp01(1 - (Math.abs(socialPressure - 0.35) / 0.35));
        const futureExpectation = clamp01(
            (livelihoodViability * 0.42) +
            (localSupport * 0.16) +
            (pairBond * 0.12) +
            (settlementMomentum * 0.14) +
            (moderateThreatCohesion * params.anxietyCohesionBonus) -
            (socialPressure * params.pressurePenalty) -
            (careLoad * 0.10) -
            (elderLoad * 0.06) -
            (clusterScale * 0.08) -
            (crowdingPressure * 0.08) -
            (rivalryPressure * 0.05) -
            (conflictBurden * 0.05) -
            (uncertaintyLevel * 0.03)
        );

        const readiness = clamp01(
            (pairBond * 0.28) +
            (localSupport * 0.23) +
            (livelihoodViability * 0.22) +
            (futureExpectation * 0.17) +
            (reproductiveTiming * 0.06) +
            (settlementMomentum * 0.08) -
            (careLoad * 0.08) -
            (crowdingPressure * 0.06) -
            (conflictBurden * 0.03)
        );

        const reproductionHazard = clamp01(
            0.02 +
            (Math.max(-0.12, readiness - params.readinessThreshold) * 0.95) +
            (pairBond * 0.16) +
            (localSupport * 0.07) +
            (futureExpectation * 0.07) +
            (reproductiveTiming * 0.10) +
            (settlementMomentum * 0.06) -
            (careLoad * 0.18) -
            (elderLoad * 0.10) -
            (clusterScale * 0.12) -
            (crowdingPressure * 0.16) -
            (rivalryPressure * 0.10) -
            (conflictBurden * 0.08) -
            (uncertaintyLevel * 0.05) -
            (socialPressure * 0.06)
        );

        return {
            ...ctx,
            affinity,
            pairBond: Math.round(pairBond * 100) / 100,
            localSupport: Math.round(localSupport * 100) / 100,
            livelihoodViability: Math.round(livelihoodViability * 100) / 100,
            futureExpectation: Math.round(futureExpectation * 100) / 100,
            moderateThreatCohesion: Math.round(moderateThreatCohesion * 100) / 100,
            reproductiveTiming: Math.round(reproductiveTiming * 100) / 100,
            settlementMomentum: Math.round(settlementMomentum * 100) / 100,
            elderLoad: Math.round(elderLoad * 100) / 100,
            clusterScale: Math.round(clusterScale * 100) / 100,
            crowdingPressure: Math.round(crowdingPressure * 100) / 100,
            rivalryPressure: Math.round(rivalryPressure * 100) / 100,
            conflictBurden: Math.round(conflictBurden * 100) / 100,
            uncertaintyLevel: Math.round(uncertaintyLevel * 100) / 100,
            careLoad: Math.round(careLoad * 100) / 100,
            dependentChildCount,
            reproductionHazard: Math.round(reproductionHazard * 100) / 100,
            readiness: Math.round(readiness * 100) / 100
        };
    }

    shouldAttemptReproductionWith(partner) {
        const ctx = this.getReproductionReadiness(partner);
        this._lastReproductionBlockInfo = ctx;
        const threshold = this.getReproductionModelParams().readinessThreshold;
        const viableBond = ctx.pairBond >= 0.58 && ctx.futureExpectation >= Math.max(0.34, threshold - 0.12);
        if (ctx.readiness < threshold && !viableBond) return false;

        const hazard = Math.max(0, Math.min(1, Number(ctx.reproductionHazard || 0)));
        const readinessLift = Math.max(0, Number(ctx.readiness || 0) - threshold);
        const attemptChance = Math.max(
            ctx.readiness >= threshold ? 0.015 : 0.005,
            Math.min(0.14, (hazard * (ctx.readiness >= threshold ? 0.18 : 0.10)) + (readinessLift * 0.08))
        );
        return Math.random() < attemptChance;
    }

    update(deltaTime, isNight, camera) {
        const activeChars = (typeof window !== 'undefined' && window.characters)
            ? window.characters
            : (typeof characters !== 'undefined' ? characters : []);
        const liveRuntime = Character.getLiveCharacterRuntime(activeChars, {
            force: !!(activeChars?.[0] && activeChars[0].id === this.id)
        });
        if (activeChars?.[0] && activeChars[0].id === this.id) {
            Character.maybeRefreshGroups(activeChars);
        }

        const districtRuntime = (typeof window !== 'undefined' && typeof window.getDistrictRuntime === 'function')
            ? window.getDistrictRuntime(this.gridPos)
            : { index: 0, isActive: true, shouldRender: true, updateInterval: 0 };
        this.districtIndex = districtRuntime.index ?? 0;
        const hungerCriticalCutoff = Math.max(18, Number((typeof window !== 'undefined' && window.foodSeekHungerThreshold !== undefined) ? window.foodSeekHungerThreshold : 35) - 8);
        const keepRealtimeDistrictUpdates = Number(this.needs?.hunger || 0) <= hungerCriticalCutoff
            || Number(this._starvationTimer || 0) > 0
            || (this.action && (this.action.type === 'COLLECT_FOOD' || this.action.type === 'EAT'));
        const shouldRender = districtRuntime.shouldRender !== false;
        if (this.mesh) this.mesh.visible = shouldRender;
        if (!shouldRender) {
            if (this.thoughtBubble) {
                this.thoughtBubble.setAttribute('data-show', 'false');
                this.thoughtBubble.style.display = 'none';
            }
            if (this.actionIconDiv) {
                this.actionIconDiv.style.opacity = 0;
            }
        }
        if (!districtRuntime.isActive && Number(districtRuntime.updateInterval || 0) > 0 && !keepRealtimeDistrictUpdates) {
            this._districtUpdateAccumulator = (this._districtUpdateAccumulator || 0) + deltaTime;
            if (this._districtUpdateAccumulator < districtRuntime.updateInterval) {
                return;
            }
            deltaTime = this._districtUpdateAccumulator;
            this._districtUpdateAccumulator = 0;
        } else {
            this._districtUpdateAccumulator = 0;
        }

        // 死亡以外のstateになったら目・口の色を黒にリセット
        if (this.state !== 'dead') {
            if (this.eyeMeshL && this.eyeMeshR) {
                this.eyeMeshL.material.color.setRGB(0,0,0);
                this.eyeMeshR.material.color.setRGB(0,0,0);
            }
            if (this.mouthMesh) {
                this.mouthMesh.material.color.setRGB(0,0,0);
            }
            this._skullShown = false;
        }
        // 死亡中は常にドクロマークを表示（3秒経過後にだけ非表示）
        if (this.state === 'dead') {
            if (this.thoughtBubble) {
                this.thoughtBubble.textContent = '💀';
                this.thoughtBubble.setAttribute('data-show', 'true');
                this.thoughtBubble.style.display = '';
                if (!this._skullTimeout) {
                    this._skullTimeout = setTimeout(() => {
                        if (this.thoughtBubble && this.state === 'dead') {
                            this.thoughtBubble.setAttribute('data-show', 'false');
                            this.thoughtBubble.style.display = 'none';
                        }
                        this._skullTimeout = null;
                    }, 3000);
                }
            }
        } else {
            if (this.thoughtBubble && this.thoughtBubble.textContent === '💀') {
                this.thoughtBubble.setAttribute('data-show', 'false');
                this.thoughtBubble.style.display = 'none';
            }
            if (this._skullTimeout) {
                clearTimeout(this._skullTimeout);
                this._skullTimeout = null;
            }
        }
        // --- 社交needs回復イベント: idle中に近くに他キャラがいれば少し回復 ---
        if (this.state === 'idle' && this.needs && this.needs.social < 100) {
            let foundNearby = false;
            const perceptionRange = (typeof window !== 'undefined' && window.perceptionRange !== undefined) ? window.perceptionRange : 2;
            const socialRecoveryMul = (typeof window !== 'undefined' && window.socialNeedRecovery !== undefined) ? Number(window.socialNeedRecovery) : 1.0;
            const nearbyChars = this.getNearbyCharacters(perceptionRange);
            if (nearbyChars.length > 0) foundNearby = true;
            if (foundNearby) {
                this.needs.social = Math.min(100, this.needs.social + deltaTime * 5 * socialRecoveryMul);
            }
        }
        // --- 空中スタック救済: 下にブロックがなければ強制落下 ---
        if (!worldData.has(`${this.gridPos.x},${this.gridPos.y-1},${this.gridPos.z}`)) {
            this._airTime = (this._airTime || 0) + deltaTime;
            if (this._airTime > 1.0) { // 1秒以上空中なら
                // 1段下に強制移動（地面が見つかるまで）
                let fallY = this.gridPos.y - 1;
                while (fallY > 0 && !worldData.has(`${this.gridPos.x},${fallY-1},${this.gridPos.z}`)) {
                    fallY--;
                }
                if (fallY >= 0) {
                    this.gridPos.y = fallY;
                    this.updateWorldPosFromGrid();
                    this._airTime = 0;
                    this.log('Rescued from air: forced drop to ground', {y: fallY});
                }
            }
        } else {
            this._airTime = 0;
        }

        // --- 汎用スタック判定＋救助（最適化版：頻度制限付き）---
        if (!this._stuckCheckCooldown) this._stuckCheckCooldown = 0;
        this._stuckCheckCooldown -= deltaTime;

        if (this._stuckCheckCooldown <= 0) {
            const stuckInfo = this.isStuck();
            this.rescueStuck(stuckInfo, deltaTime);
            this._stuckCheckCooldown = 0.3; // 0.3秒ごとにチェック
        }

        // Claim land underfoot every update
        this.claimCurrentLand();

        // --- サバイバル本能: needsが0なら自動で少し回復（死亡防止） ---
        if (this.needs) {
            let revived = false;
            let allAboveThreshold = true;
            for (const k of ['hunger','energy','safety','social']) {
                if (this.needs[k] !== undefined && this.needs[k] <= 0) {
                    this.needs[k] = 5 + Math.random()*5; // 5〜10回復
                    revived = true;
                }
                if (this.needs[k] === undefined || this.needs[k] < 5) allAboveThreshold = false;
            }
            // needsが全て5以上なら必ず復帰
            if ((revived || allAboveThreshold) && this.state === 'dead' && allAboveThreshold) {
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 0.01;
                this._skullShown = false;
                if (this.eyeMeshL && this.eyeMeshR) {
                    this.eyeMeshL.material.color.setRGB(0,0,0);
                    this.eyeMeshR.material.color.setRGB(0,0,0);
                }
                if (this.mouthMesh) {
                    this.mouthMesh.material.color.setRGB(0,0,0);
                }
                // AI行動決定を即時実行
                if (typeof this.decideNextAction === 'function') {
                    setTimeout(() => { this.decideNextAction(isNight); }, 0);
                }
            }
        }

        // --- 完全閉じ込め救済: 周囲8方向すべてブロックで埋まっている場合、強制的に1つ壊す ---
        // Skip while inside home — character is invisible and home walls should not be destroyed
        const _insideHome = this._homeAbsorb && (this._homeAbsorb.phase === 'inside' || this._homeAbsorb.phase === 'entering');
        let surrounded = _insideHome ? false : true;
        let breakable = null;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                const x = this.gridPos.x + dx, y = this.gridPos.y, z = this.gridPos.z + dz;
                const key = `${x},${y},${z}`;
                const blockId = worldData.get(key);
                if (blockId === undefined || blockId === null || blockId === BLOCK_TYPES.AIR.id) {
                    surrounded = false;
                } else if (!breakable) {
                    // AIRやBED以外なら壊せる
                    if (blockId !== BLOCK_TYPES.BED.id) breakable = {x, y, z};
                }
            }
        }
        if (surrounded && breakable) {
            // Use reservation-based removal to avoid races
            this._digAnimTimer = 0.5;
            this._digAnimTarget = { x: breakable.x, y: breakable.y, z: breakable.z };
            this.reserveAndRemoveBlock(breakable.x, breakable.y, breakable.z);
            this.log('Break out: forcibly removed block to escape enclosure (reserved)', breakable);
        }
        // Visualize owned land
        this.visualizeOwnedLand();
        // Check for land competition if standing on other's land
        const otherOwner = this.isLandOwnedByOther(this.gridPos);
        if (otherOwner) {
            this.contestLand(otherOwner);
        }
        if (this.state === 'dead') {
            this.updateThoughtBubble(isNight, camera);
            return;
        }
        // --- meeting状態のとき、actionCooldownが切れたらidleに戻す ---
        if (this.state === 'meeting') {
            this.actionCooldown -= deltaTime;
            if (this.actionCooldown <= 0) {
                this.state = 'idle';
                this.action = null;
            }
            this.updateThoughtBubble(isNight, camera);
            return;
        }

        // --- working状態での段階的処理継続 ---
        if (this.state === 'working' && this.action) {
            // Skip work while inside home — character is invisible and shouldn't be digging
            if (this._homeAbsorb && (this._homeAbsorb.phase === 'inside' || this._homeAbsorb.phase === 'entering')) {
                this.setIdleState({ clearAction: true, cooldown: 1.0 });
                this.updateAnimations(deltaTime);
                this.updateThoughtBubble(isNight, camera);
                return;
            }
            this.log(`⚡ continuing processing in working state: ${this.action.type}`, this.action);
            if (!this.runWorkAction(this.action.type, deltaTime)) {
                this.log(`Unhandled working action: ${this.action.type}`);
                this.setIdleState({ clearAction: true });
            }
            this.updateAnimations(deltaTime); // アニメーション（掘る動作など）を更新
            this.updateThoughtBubble(isNight, camera);
            return;
        }
        // --- Needs decay (bak_game.js準拠) ---
        const oldSafety = this.needs.safety;
        const hungerDecayRate = (typeof window !== 'undefined' && window.hungerDecayRate !== undefined) ? Number(window.hungerDecayRate) : 0.7;
        const activeEnergyDrainRate = (typeof window !== 'undefined' && window.activeEnergyDrainRate !== undefined) ? Number(window.activeEnergyDrainRate) : 2;
        const unsafeNightSafetyDecayRate = (typeof window !== 'undefined' && window.unsafeNightSafetyDecayRate !== undefined) ? Number(window.unsafeNightSafetyDecayRate) : 5;
        const daytimeSafetyRecoveryRate = (typeof window !== 'undefined' && window.daytimeSafetyRecoveryRate !== undefined) ? Number(window.daytimeSafetyRecoveryRate) : 16;
        // Fat-burning buffer: when hungry and fat reserves remain, burn fat before hunger drops further
        const fatBurnFraction = (typeof window !== 'undefined' && window.fatBurnFraction !== undefined) ? Number(window.fatBurnFraction) : 0.6;
        const _rawHungerDrain = deltaTime * hungerDecayRate * this.personality.diligence;
        if (this.needs.hunger <= 15 && (this.fatReserve || 0) > 0) {
            const _fatBurn = Math.min(this.fatReserve, _rawHungerDrain * fatBurnFraction);
            this.fatReserve = Math.max(0, this.fatReserve - _fatBurn);
            this.needs.hunger -= (_rawHungerDrain - _fatBurn);
        } else {
            this.needs.hunger -= _rawHungerDrain;
        }
        const socialNeedDecayRate = (typeof window !== 'undefined' && window.socialNeedDecayRate !== undefined) ? Number(window.socialNeedDecayRate) : 0.8;
        this.needs.social -= deltaTime * socialNeedDecayRate;
        // Activity-differentiated energy cost:
        // Heavy labor (build/chop/dig) > foraging > moving > socializing > resting
        // Combat stress adds a flat +3/s on top when _nearEnemy is true.
        if (this.state === 'moving' || this.state === 'working' || this.state === 'socializing') {
            const _actionType = this.action?.type || '';
            const _isHeavyLabor = _actionType === 'BUILD_HOME' || _actionType === 'CHOP_WOOD' || _actionType === 'DESTROY_BLOCK';
            const _isForaging   = _actionType === 'COLLECT_FOOD' || _actionType === 'EAT';
            let _costMul = _isHeavyLabor ? 2.2
                         : _isForaging   ? 1.4
                         : this.state === 'socializing' ? 0.3
                         : 1.0;
            if (_isHeavyLabor && this.gridPos) {
                const _wsDrain = getWorkshopEfficiencyBonus(this.gridPos.x, this.gridPos.z);
                if (_wsDrain.bonus > 0) _costMul *= Math.max(0.55, 1 - _wsDrain.bonus * 0.6);
            }
            this.needs.energy -= deltaTime * activeEnergyDrainRate * _costMul;
        }
        // Combat adrenaline drain: extra 3/s when near an enemy regardless of state
        if (this._nearEnemy) {
            this.needs.energy -= deltaTime * 3.0;
        }
        // Thermal drain: cold season × outdoor exposure (campfire proximity gives shelter)
        {
            const thermalDrainRate = (typeof window !== 'undefined' && window.thermalDrainRate !== undefined) ? Number(window.thermalDrainRate) : 0.3;
            const campfireWarmthRadius = (typeof window !== 'undefined' && window.campfireWarmthRadius !== undefined) ? Number(window.campfireWarmthRadius) : 5;
            const _si = (typeof window !== 'undefined' && window.currentSeasonInfo) ? window.currentSeasonInfo : null;
            const _sp = _si ? _si.phase : 0.5;
            const _isWinter     = _sp > 0.78 || _sp < 0.06;
            const _isColdSeason = _sp > 0.65 || _sp < 0.15; // late-autumn through early-spring
            const _isOutdoor    = !(this._homeAbsorb && (this._homeAbsorb.phase === 'inside' || this._homeAbsorb.phase === 'entering'));
            if (_isColdSeason && _isOutdoor) {
                const _coldIntensity = _isWinter ? 1.0 : 0.45;
                const _fires = (typeof window !== 'undefined' && window._activeCampfirePositions) || [];
                const _nearFire = _fires.some(fp =>
                    Math.abs(this.gridPos.x - fp.x) + Math.abs(this.gridPos.z - fp.z) <= campfireWarmthRadius
                );
                if (!_nearFire) {
                    this.needs.energy -= deltaTime * thermalDrainRate * _coldIntensity;
                    this._coldExposed = true;
                } else {
                    this._coldExposed = false;
                }
            } else {
                this._coldExposed = false;
            }
        }
        if (isNight && !this.isSafe(isNight)) {
            this.needs.safety -= deltaTime * unsafeNightSafetyDecayRate;
        } else if (!isNight) {
            this.needs.safety = Math.min(100, this.needs.safety + deltaTime * daytimeSafetyRecoveryRate);
        }
        // --- needsの下限を0にクリップ ---
        this.needs.hunger = Math.max(this.needs.hunger, 0);
        this.needs.social = Math.max(this.needs.social, 0);
        this.needs.energy = Math.max(this.needs.energy, 0);
        this.needs.safety = Math.max(this.needs.safety, 0);

        // --- Disease (SIR model) ---
        // State transitions and cost application.  Transmission is checked in a throttled block below.
        const diseaseDurationMinSeconds = (typeof window !== 'undefined' && window.diseaseDurationMinSeconds !== undefined) ? Number(window.diseaseDurationMinSeconds) : 90;
        const diseaseDurationRangeSeconds = (typeof window !== 'undefined' && window.diseaseDurationRangeSeconds !== undefined) ? Number(window.diseaseDurationRangeSeconds) : 90;
        const diseaseImmunityMinSeconds = (typeof window !== 'undefined' && window.diseaseImmunityMinSeconds !== undefined) ? Number(window.diseaseImmunityMinSeconds) : 300;
        const diseaseImmunityRangeSeconds = (typeof window !== 'undefined' && window.diseaseImmunityRangeSeconds !== undefined) ? Number(window.diseaseImmunityRangeSeconds) : 180;
        const diseaseEnergyDrainRate = (typeof window !== 'undefined' && window.diseaseEnergyDrainRate !== undefined) ? Number(window.diseaseEnergyDrainRate) : 0.5;
        const diseaseHungerDrainRate = (typeof window !== 'undefined' && window.diseaseHungerDrainRate !== undefined) ? Number(window.diseaseHungerDrainRate) : 0.15;
        const diseaseMovementSpeedMultiplier = (typeof window !== 'undefined' && window.diseaseMovementSpeedMultiplier !== undefined) ? Number(window.diseaseMovementSpeedMultiplier) : 0.70;
        if (this._diseaseState === 'infected') {
            this._diseaseTimer -= deltaTime;
            // Infected: mild energy + hunger drain, reduced movement speed
            this.needs.energy -= deltaTime * diseaseEnergyDrainRate;
            this.needs.hunger -= deltaTime * diseaseHungerDrainRate;
            if (this.movementSpeed && !this._preDiseaseSpeed) {
                this._preDiseaseSpeed = this.movementSpeed;
                this.movementSpeed = this.movementSpeed * diseaseMovementSpeedMultiplier;
            }
            if (this._diseaseTimer <= 0) {
                this._diseaseState = 'recovered';
                this._immuneTimer  = diseaseImmunityMinSeconds + Math.random() * diseaseImmunityRangeSeconds;
                if (this._preDiseaseSpeed) { this.movementSpeed = this._preDiseaseSpeed; this._preDiseaseSpeed = null; }
            }
        } else if (this._diseaseState === 'recovered') {
            this._immuneTimer -= deltaTime;
            if (this._immuneTimer <= 0) this._diseaseState = null; // back to susceptible
        }

        // Throttled disease transmission check (every ~3s per character)
        this._diseaseTransmitTick = (this._diseaseTransmitTick || 0) + deltaTime;
        if (this._diseaseTransmitTick >= 3.0) {
            this._diseaseTransmitTick = 0;
            const diseaseTransmissionChance = (typeof window !== 'undefined' && window.diseaseTransmissionChance !== undefined) ? Number(window.diseaseTransmissionChance) : 0.025;
            const diseaseTransmissionRange = (typeof window !== 'undefined' && window.diseaseTransmissionRange !== undefined) ? Number(window.diseaseTransmissionRange) : 1;
            const diseaseSpontaneousChance = (typeof window !== 'undefined' && window.diseaseSpontaneousChance !== undefined) ? Number(window.diseaseSpontaneousChance) : 0.0005;
            if (this._diseaseState === 'infected') {
                // Spread to nearby susceptible characters
                const _allChars = (typeof window !== 'undefined' && window.characters)
                    ? window.characters : (typeof characters !== 'undefined' ? characters : []);
                for (const _other of _allChars) {
                    if (!_other || _other.id === this.id || _other.state === 'dead') continue;
                    if (_other._diseaseState !== null) continue; // already infected or immune
                    const _dist = Math.abs(this.gridPos.x - _other.gridPos.x) + Math.abs(this.gridPos.z - _other.gridPos.z);
                    if (_dist > diseaseTransmissionRange) continue;
                    if (Math.random() < diseaseTransmissionChance) {
                        _other._diseaseState = 'infected';
                        _other._diseaseTimer = diseaseDurationMinSeconds + Math.random() * diseaseDurationRangeSeconds;
                    }
                }
            } else if (this._diseaseState === null) {
                // Spontaneous infection: very rare environmental source
                if (Math.random() < diseaseSpontaneousChance) {
                    this._diseaseState = 'infected';
                    this._diseaseTimer = diseaseDurationMinSeconds + Math.random() * diseaseDurationRangeSeconds;
                }
            }
        }

        // --- Support comfort: nearby trusted ties reduce social depletion and improve night safety ---
        if (this.relationships && this.relationships.size > 0) {
            const _supportCharsById = liveRuntime?.aliveById instanceof Map ? liveRuntime.aliveById : new Map();
            const { ally, bonded } = this.getRelationshipThresholds();
            const { nearbyRadius, groupBonus, allyPresenceBonus, comfortRecoveryRate, groupComfortScale, nightSafetyAllyBonus, nightSafetyBondedBonus } = this.getSupportModelParams();
            const householdSupport = this.getNearbyHouseholdSupport(nearbyRadius + 1);
            const crowdingBurden = Math.max(0, (householdSupport.nearbyCount || 0) - 4);
            let hasNearbyTrustedTie = false;
            for (const [otherId, aff] of this.relationships.entries()) {
                if (aff < ally) continue;
                const other = _supportCharsById.get(String(otherId));
                if (!other?.gridPos) continue;
                const d = Math.abs(this.gridPos.x - other.gridPos.x) + Math.abs(this.gridPos.z - other.gridPos.z);
                if (d <= nearbyRadius) {
                    hasNearbyTrustedTie = true;
                    this._socialAnchorId = other.id;
                    if (isNight) {
                        const bonus = aff >= bonded ? nightSafetyBondedBonus : nightSafetyAllyBonus;
                        this.needs.safety = Math.min(100, this.needs.safety + deltaTime * bonus);
                    }
                    break;
                }
            }
            if (!hasNearbyTrustedTie && householdSupport.hasNearby && isNight) {
                this.needs.safety = Math.min(100, this.needs.safety + deltaTime * (nightSafetyAllyBonus * 0.8));
            }
            if (hasNearbyTrustedTie || householdSupport.hasNearby || this.groupId) {
                const passiveSupport =
                    (hasNearbyTrustedTie ? allyPresenceBonus : 0) +
                    (householdSupport.hasNearby ? Math.min(allyPresenceBonus, 0.18 + (householdSupport.nearbyCount * 0.04)) : 0) +
                    (this.groupId ? (groupBonus * groupComfortScale) : 0);
                const supportSaturation = Math.max(0.4, 1 - Math.min(0.45, crowdingBurden * 0.06));
                if (passiveSupport > 0) {
                    this.needs.social = Math.min(100, this.needs.social + (deltaTime * comfortRecoveryRate * passiveSupport * supportSaturation));
                }
                if (!isNight && crowdingBurden > 2) {
                    this.needs.social = Math.max(0, this.needs.social - deltaTime * Math.min(0.18, crowdingBurden * 0.02));
                }
            }
        }

        {
            const clamp01Local = (value) => Math.max(0, Math.min(1, Number(value) || 0));
            this._uncertaintyTick = (this._uncertaintyTick || 0) + deltaTime;
            if (this._uncertaintyTick >= 6) {
                this._uncertaintyTick = 0;
                const districtCtx = this.getDistrictSocialContext ? this.getDistrictSocialContext() : {};
                const baseShock = clamp01Local(
                    (Number(districtCtx.conflictLevel || 0) * 0.30) +
                    (Number(districtCtx.timeStress || 0) * 0.18) +
                    (Number(districtCtx.housingPressure || 0) * 0.14) +
                    (Math.random() * 0.18)
                );
                this._uncertaintyShock = clamp01Local(((Number(this._uncertaintyShock || 0.12)) * 0.70) + (baseShock * 0.30));
            }
            const conflictCtx = this.getConflictEnvironmentContext ? this.getConflictEnvironmentContext(5) : null;
            const householdSupport = this.getNearbyHouseholdSupport(4);
            const cohesionShield = clamp01Local(
                (this.groupId ? 0.24 : 0) +
                (this.homePosition ? 0.18 : 0) +
                (householdSupport.hasNearby ? Math.min(0.24, householdSupport.nearbyCount * 0.05) : 0)
            );
            const rawTension = clamp01Local(conflictCtx?.conflictBurden ?? 0);
            const tension = clamp01Local(Math.max(0, rawTension - (cohesionShield * 0.60)));
            if (tension > 0.16) {
                if (!this.isSafe(isNight) && !householdSupport.hasNearby) {
                    this.needs.safety = Math.max(0, this.needs.safety - deltaTime * (0.08 * tension));
                }
                if (!this.groupId || (conflictCtx?.hostileGroupCount || 0) > 0) {
                    this.needs.social = Math.max(0, this.needs.social - deltaTime * (0.05 * tension));
                }
                if (householdSupport.target && this.state === 'idle' && !isNight) {
                    this._socialAnchorId = householdSupport.target.id;
                }
            }
        }

        if (isNight && oldSafety > this.needs.safety) {
            this.learn && this.learn({ type: 'SAFETY_DECREASE' });
        }

        // --- 飢餓死判定: hunger=0 が続いた秒数が閾値を超えたら starvation 死 ---
        if (this.needs.hunger <= 0) {
            this._starvationTimer = (this._starvationTimer || 0) + deltaTime;
            const starvDelay = (typeof window !== 'undefined' && window.starvationDeathDelaySeconds !== undefined) ? window.starvationDeathDelaySeconds : 10;
            if (this._starvationTimer >= starvDelay) {
                this.die('starvation');
                this.updateThoughtBubble(isNight, camera);
                return;
            }
        } else {
            this._starvationTimer = 0;
        }

        // Hunger emergency must preempt long rest/work loops.
        // Without this, characters can remain in non-food states even while edible fruit exists.
        {
            const emergencyFoodThreshold = Math.max(15, Number((typeof window !== 'undefined' && window.foodSeekHungerThreshold !== undefined) ? window.foodSeekHungerThreshold : 35) - 10);
            const activeFoodAction = this.action && (this.action.type === 'COLLECT_FOOD' || this.action.type === 'EAT');
            const isFoodEmergency = Number(this.needs?.hunger || 0) <= emergencyFoodThreshold || Number(this._starvationTimer || 0) > 0;
            // Include 'idle' so that any pending actionCooldown is cancelled immediately
            // when hunger hits emergency level. Previously, a 1–8s idle cooldown (e.g.
            // post-build) would block food-seeking until the stall detector fired (>8s).
            // Protect BUILD_HOME/CHOP_WOOD/DESTROY_BLOCK from mid-work interruption:
            // abandoning mid-build triggers an infinite pick→start→abandon loop. Only
            // override when _starvationTimer > 0 (actual starvation started, not just low hunger).
            const _starvActive = Number(this._starvationTimer || 0) > 0;
            const _importantWorkActive = !_starvActive && this.state === 'working' && this.action && ['BUILD_HOME', 'CHOP_WOOD', 'DESTROY_BLOCK'].includes(this.action.type);
            const preemptibleState = this.state === 'idle' || this.state === 'resting' || (this.state === 'working' && !_importantWorkActive) || this.state === 'meeting' || this.state === 'confused' || this.state === 'socializing' || (this.state === 'moving' && !activeFoodAction);

            // Throttle: when findClosestFood() returns null (dense settlement, no reachable food),
            // the character falls back to REST/WANDER. Without this guard, the block re-fires
            // every tick (every 0.25s), calling expensive A* pathfinding 48×/tick = sim hang.
            // Allow re-fire at most once per 2 sim-seconds; immediate re-fire only when transitioning
            // into emergency from above the threshold.
            if (this._foodEmergencyCooldown > 0) {
                this._foodEmergencyCooldown -= deltaTime;
            }
            if (!isFoodEmergency) {
                // Reset so the next emergency entry fires immediately
                this._foodEmergencyCooldown = 0;
            }
            if (isFoodEmergency && preemptibleState && !activeFoodAction && !(this._foodEmergencyCooldown > 0)) {
                this._foodEmergencyCooldown = 2.0; // 2 sim-seconds = 8 ticks at dt=0.25
                this.releaseReservedSidestep && this.releaseReservedSidestep();
                this.clearNavigationState();
                this.action = null;
                this.state = 'idle';
                this.actionCooldown = 0;
                this.log('Interrupting non-food state for hunger emergency', { hunger: Number(this.needs?.hunger || 0), starvationTimer: Number(this._starvationTimer || 0) });
                this.decideNextAction && this.decideNextAction(isNight);
            }
        }

        // --- 孤立コスト: グループに属さないキャラはsafetyが追加で減衰する ---
        // isolationPenalty=0 → 無効。isolationPenalty=1 → 夜の屋外と同程度の追加圧力。
        {
            const penalty = (typeof window !== 'undefined' && window.isolationPenalty !== undefined) ? Number(window.isolationPenalty) : 0.4;
            const nearbyHouseholdSupport = this.getNearbyHouseholdSupport(3);
            if (penalty > 0 && !this.groupId && !nearbyHouseholdSupport.hasNearby) {
                this.needs.safety = Math.max(0, this.needs.safety - deltaTime * 5 * penalty);
            }
        }

        // Recovery
        if (this.state === 'resting') {
            const restEnergyRecoveryRate = (typeof window !== 'undefined' && window.restEnergyRecoveryRate !== undefined) ? Number(window.restEnergyRecoveryRate) : 10;
            // Home recovery bonus: having a settled home (any type) improves energy recovery.
            // Underground shelters with a ChargeStone give the full CSMult bonus.
            // Wood/stone homes give a partial bonus (base 1.2x) reflecting psychological shelter value.
            let _csMult = 1.0;
            if (this.homePosition) {
                const _csKey = `${this.homePosition.x},${this.homePosition.y},${this.homePosition.z}`;
                const _csVal = worldData.get(_csKey);
                const _csId = (_csVal && typeof _csVal === 'object') ? _csVal.id : _csVal;
                const _fullMult = (typeof window !== 'undefined' && window.chargeStoneRecoveryMult !== undefined) ? Number(window.chargeStoneRecoveryMult) : 1.5;
                if (_csId === BLOCK_TYPES.BED?.id) {
                    _csMult = _fullMult;
                } else {
                    // Any other home type: partial bonus (midpoint between 1.0 and full mult)
                    _csMult = 1.0 + (_fullMult - 1.0) * 0.5;
                }
            }
            // Aging: elders recover energy more slowly — the body takes longer to recuperate.
            // mobilityMul already < 1 for elders; use it to scale recovery rate (soft, not 1:1).
            const _agingRecovMul = this.getAgingProfile
                ? (0.55 + (this.getAgingProfile().mobilityMul || 1.0) * 0.45)
                : 1.0;
            this.needs.energy = Math.min(100, this.needs.energy + deltaTime * restEnergyRecoveryRate * _csMult * _agingRecovMul);
            if (this.needs.energy >= 100) {
                this.state = 'idle';
                this.learn && this.learn({ type: 'FOUND_SHELTER' });
                if (this.provisionalHome === null) {
                    this.provisionalHome = this.pickCompactHomeSpot ? this.pickCompactHomeSpot(this.gridPos) : { ...this.gridPos };
                }
            }
        }

        // Natural adaptation from prolonged stress (sampled at low frequency).
        this._learningTick = (this._learningTick || 0) + deltaTime;
        if (this._learningTick >= 2.0) {
            this._learningTick = 0;
            const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
            const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
            if (this.needs.hunger <= hungerEmergency + 8) this.learn && this.learn({ type: 'HUNGER_STRESS' });
            if (this.needs.energy <= energyEmergency + 8) this.learn && this.learn({ type: 'ENERGY_STRESS' });
            if (this.state === 'socializing' && this.needs.social > 80) this.learn && this.learn({ type: 'SOCIAL_SUCCESS' });

            // 近接敵フラグを2秒ごとに更新 (O(n) max = relationships.size)
            this._nearEnemy = false;
            if (this.relationships && this.relationships.size > 0) {
                const _floor = (typeof window !== 'undefined' && window.affinityFloor !== undefined) ? Number(window.affinityFloor) : 5;
                const { ally } = this.getRelationshipThresholds();
                const _runtime2s = Character.getLiveCharacterRuntime();
                const _aliveById2s = _runtime2s.aliveById;
                for (const [otherId, aff] of this.relationships.entries()) {
                    const other = _aliveById2s.get(String(otherId));
                    if (!other) continue;
                    const crossGroupThreat = !!this.groupId && !!other.groupId && this.groupId !== other.groupId && aff < Math.max(_floor + 8, ally - 10);
                    if (aff <= _floor + 3 || crossGroupThreat) {
                        const dx = Math.abs(this.gridPos.x - other.gridPos.x);
                        const dz = Math.abs(this.gridPos.z - other.gridPos.z);
                        if (dx + dz <= 5) { this._nearEnemy = true; break; }
                    }
                }

                // Food donation: well-fed ally/bonded shares food with nearby hungry partner (every 2s tick)
                if (this.needs.hunger > 70) {
                    const { ally } = this.getRelationshipThresholds();
                    const { nearbyRadius } = this.getSupportModelParams();
                    for (const [otherId, aff] of this.relationships.entries()) {
                        if (aff >= ally) {
                            const other = _aliveById2s.get(String(otherId));
                            if (other && other.needs.hunger < 40) {
                                const d = Math.abs(this.gridPos.x - other.gridPos.x) + Math.abs(this.gridPos.z - other.gridPos.z);
                                if (d <= nearbyRadius) {
                                    const donation = Math.min(20, this.needs.hunger - 50); // never drop below 50
                                    if (donation > 0) {
                                        this.needs.hunger -= donation;
                                        other.needs.hunger = Math.min(100, other.needs.hunger + donation);
                                        this.noteMutualContact(other);
                                        this.log(`Donated ${donation.toFixed(1)} food to ${this.getRelationshipClass(otherId)} #${otherId} (aff=${aff.toFixed(0)})`);
                                        this.showActionIcon('🤝', 1.5);
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        this._tickCulturalDrift(deltaTime);
        // --- Affinity decay: slowly reduce affinity over time to stabilize long-term behavior ---
        try {
            const decayRate = (typeof window !== 'undefined' && window.affinityDecayRate !== undefined) ? Number(window.affinityDecayRate) : 0;
            const bondPersistence = (typeof window !== 'undefined' && window.bondPersistence !== undefined) ? Number(window.bondPersistence) : 1.0;
            const effectiveDecayRate = decayRate / Math.max(0.25, bondPersistence);
            if (decayRate > 0 && this.relationships && this.relationships.size > 0) {
                const keysToRemove = [];
                for (const [otherId, aff] of this.relationships.entries()) {
                    let newAff = aff - effectiveDecayRate * deltaTime;
                    // clamp and removal
                    if (newAff <= 0) {
                        // floor: keep relationship as low-affinity tension rather than erasing it
                        const affinityFloor = (typeof window !== 'undefined' && window.affinityFloor !== undefined) ? Number(window.affinityFloor) : 5;
                        this.relationships.set(otherId, affinityFloor);
                    } else {
                        const maxAffinity = (typeof window !== 'undefined' && window.maxAffinity !== undefined) ? window.maxAffinity : 100;
                        if (newAff > maxAffinity) newAff = maxAffinity;
                        this.relationships.set(otherId, newAff);
                    }
                }
                // keysToRemove is now unused (floor replaces delete), but keep for safety
                for (const k of keysToRemove) {
                    this.relationships.delete(k);
                }
            }
        } catch (e) { /* non-fatal */ }
        // Periodic pruning: delete stale weak-tie entries (≤ affinityFloor) every 60 sim-seconds.
        // Prevents unbounded Map growth in long runs. Kinship entries (parent/child/sibling)
        // start at 24+ so are never affected by the default floor of 5.
        try {
            this._relPruneTimer = (this._relPruneTimer || 0) + deltaTime;
            if (this._relPruneTimer >= 60 && this.relationships && this.relationships.size > 0) {
                this._relPruneTimer = 0;
                const _pruneFloor = (typeof window !== 'undefined' && window.affinityFloor !== undefined) ? Number(window.affinityFloor) : 5;
                const { acquaintance, ally, bonded } = this.getRelationshipThresholds();
                const { nearbyRadius } = this.getSupportModelParams();
                const _nowSec = this.getSimTimeSeconds();
                const _runtime = Character.getLiveCharacterRuntime();
                // These are implementation constants for conservative social-memory fading,
                // not experiment-facing tuning knobs: weak ties fade after long inactivity,
                // while household and strong bonds remain intact.
                const weakTieForgetSeconds = 90;
                const midTieCooloffSeconds = 180;
                for (const [_oid, _aff] of Array.from(this.relationships.entries())) {
                    const _oidKey = String(_oid);
                    const other = _runtime?.aliveById?.get(_oidKey);
                    if (!other) {
                        this.relationships.delete(_oid);
                        this._relationshipContactAt?.delete?.(_oidKey);
                        if (String(this._socialAnchorId || '') === _oidKey) this._socialAnchorId = null;
                        continue;
                    }
                    if (this.isHouseholdTie(other) || _aff >= bonded) {
                        this.touchRelationshipRecency(_oid, _nowSec);
                        continue;
                    }
                    const lastContact = Number(this._relationshipContactAt?.get?.(_oidKey) || 0);
                    const sinceContact = lastContact > 0 ? Math.max(0, _nowSec - lastContact) : Infinity;
                    const dist = other.gridPos
                        ? Math.abs(this.gridPos.x - other.gridPos.x) + Math.abs(this.gridPos.y - other.gridPos.y) + Math.abs(this.gridPos.z - other.gridPos.z)
                        : Infinity;
                    if (_aff <= _pruneFloor) {
                        this.relationships.delete(_oid);
                        this._relationshipContactAt?.delete?.(_oidKey);
                        if (String(this._socialAnchorId || '') === _oidKey) this._socialAnchorId = null;
                        continue;
                    }
                    if (_aff < acquaintance && sinceContact >= weakTieForgetSeconds && dist > (nearbyRadius + 2)) {
                        this.relationships.delete(_oid);
                        this._relationshipContactAt?.delete?.(_oidKey);
                        if (String(this._socialAnchorId || '') === _oidKey) this._socialAnchorId = null;
                        continue;
                    }
                    if (_aff < ally && sinceContact >= midTieCooloffSeconds && dist > (nearbyRadius * 2)) {
                        const cooled = Math.max(_pruneFloor, _aff - Math.max(4, (_aff - acquaintance) * 0.35));
                        this.relationships.set(_oid, cooled);
                        if (cooled <= _pruneFloor + 1 && String(this._socialAnchorId || '') === _oidKey) this._socialAnchorId = null;
                    }
                }
            }
        } catch (e) { /* non-fatal */ }
        if (this.state === 'socializing') {
            const partner = this.action?.target;
            const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
            const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
            // Begin repeat-contact persistence once a tie is at least familiar,
            // otherwise the model produces too many shallow contacts that never deepen.
            const { acquaintance: socialAnchorAffinity, bonded: socializeCompletionAffinity } = this.getRelationshipThresholds();
            const { nearbyRadius } = this.getSupportModelParams();

            if (partner && partner.state === 'socializing') {
                const contactTs = this.getSimTimeSeconds();
                this.noteMutualContact(partner, contactTs);
                // 双方の緊急ニーズをチェック（中断条件）
                // Energy interrupt uses a tighter floor (10) so socializing isn't cut short
                // every time energy dips below the rest-threshold (32). AI still routes to
                // REST after socializing ends via the normal PRIORITY 0 energy emergency check.
                // Hunger interrupt uses hungerEmergency (default 5) — the actual death threshold.
                // Exiting socializing earlier (at foodSeekHungerThreshold) was tried but caused
                // rapid preempt→SOCIALIZE cycling when findClosestFood() returns null.
                // The correct guard is in AI_rulebase.js: all SOCIALIZE picks require
                // hunger > foodSeekHungerThreshold so preemption can never re-select SOCIALIZE.
                const myCritical = (this.needs.hunger <= hungerEmergency || this.needs.energy <= 10);
                const partnerCritical = (partner.needs?.hunger <= hungerEmergency || partner.needs?.energy <= 10);

                if (myCritical || partnerCritical) {
                    this.state = 'idle';
                    this.action = null;
                    this.actionCooldown = 0.1;
                    partner.state = 'idle';
                    partner.action = null;
                    partner.actionCooldown = 0.1;
                    return;
                }

                // needs.social回復速度を調整
                const socialRecoveryMul = (typeof window !== 'undefined' && window.socialNeedRecovery !== undefined) ? Number(window.socialNeedRecovery) : 1.0;
                this.needs.social = Math.min(100, this.needs.social + deltaTime * 8 * socialRecoveryMul);
                // affinity上昇速度をパラメータ化（sidebar.jsで調整可能）
                const affinityRate = (typeof window !== 'undefined' && window.affinityIncreaseRate !== undefined) ? Number(window.affinityIncreaseRate) : 10;
                const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0));
                const mySupportScore = clamp01(this.getRelationshipSnapshot(4)?.supportScore ?? 0);
                const partnerSupportScore = clamp01(partner.getRelationshipSnapshot(4)?.supportScore ?? 0);
                const avgSocialSaturation = clamp01(((Number(this.needs?.social || 0) / 100) + (Number(partner.needs?.social || 0) / 100)) / 2);
                const avgSafetySaturation = clamp01(((Number(this.needs?.safety || 0) / 100) + (Number(partner.needs?.safety || 0) / 100)) / 2);
                const supportGap = clamp01(1 - ((mySupportScore + partnerSupportScore) / 2));
                const sharedNeed = clamp01(((1 - avgSocialSaturation) * 0.45) + ((1 - avgSafetySaturation) * 0.30) + (supportGap * 0.25));
                const socialPressure = clamp01(this.getDistrictSocialContext()?.socialPressure ?? 0);
                const moderateThreatCohesion = clamp01(1 - (Math.abs(socialPressure - 0.35) / 0.35));
                const allyPresenceBonus = Math.max(0, Math.min(1, Number((typeof window !== 'undefined' && window.supportAllyPresenceBonus !== undefined) ? window.supportAllyPresenceBonus : 0.22)));
                const anxietyCohesionBonus = Math.max(0, Math.min(0.4, Number((typeof window !== 'undefined' && window.reproductionAnxietyCohesionBonus !== undefined) ? window.reproductionAnxietyCohesionBonus : 0.08)));
                let affinity = this.relationships.get(partner.id) || 0;
                const affinityBeforeTick = affinity;
                const { trustedTieBonus, socialAnchorBias } = this.getSocialDecisionParams();
                const familiarMomentum = affinity >= socialAnchorAffinity ? Math.min(0.24, (trustedTieBonus / 100) * 0.3) : 0;
                const anchoredTie = (String(this._socialAnchorId || '') === String(partner.id) || String(partner._socialAnchorId || '') === String(this.id)) && affinity >= socialAnchorAffinity;
                const anchorMomentum = anchoredTie ? (socialAnchorBias * 0.35) : 0;
                const bondGainMultiplier = 1 + Math.min(0.9, (sharedNeed * allyPresenceBonus) + (moderateThreatCohesion * anxietyCohesionBonus) + familiarMomentum + anchorMomentum);
                affinity += deltaTime * affinityRate * bondGainMultiplier;
                Character.markGroupsDirty(activeChars);
                // clamp affinity: personality trait distance lowers the ceiling
                const maxAffinity = (typeof window !== 'undefined' && window.maxAffinity !== undefined) ? window.maxAffinity : 100;
                const capReduction = (typeof window !== 'undefined' && window.traitAffinityCapReduction !== undefined) ? window.traitAffinityCapReduction : 0.6;
                const traitDist = Character.computeTraitDistance(this.personality, partner.personality);
                // affinityCap: at traitDist=0 (identical) → maxAffinity; at traitDist=1 (opposite) → maxAffinity*(1-capReduction)
                const affinityCap = maxAffinity * (1.0 - capReduction * traitDist);
                if (affinity > affinityCap) affinity = affinityCap;
                this.relationships.set(partner.id, affinity);
                // --- Bond-formation visual: fire once when a tie first crosses ally/bonded tier ---
                // Only the numerically-smaller id fires, since both characters run this same
                // block independently and would otherwise double-trigger the effect per pair.
                if (Number(this.id) < Number(partner.id)) {
                    const { ally: _allyT, bonded: _bondedT } = this.getRelationshipThresholds();
                    const _crossedBonded = affinityBeforeTick < _bondedT && affinity >= _bondedT;
                    const _crossedAlly = !_crossedBonded && affinityBeforeTick < _allyT && affinity >= _allyT;
                    if (_crossedBonded || _crossedAlly) {
                        try {
                            const _bsp = this.getScreenPosition && this.getScreenPosition();
                            if (_bsp) spawnScreenEffect(_bsp.x, _bsp.y, 'bond');
                        } catch (_) {}
                        if (typeof playSound === 'function') { try { playSound('bond'); } catch (_) {} }
                        if (typeof window !== 'undefined' && typeof window.logChronicleEvent === 'function') {
                            try {
                                const _label = _crossedBonded ? 'bonded' : 'became allies';
                                window.logChronicleEvent('💞', `#${this.id} and #${partner.id} ${_label}`, 'bond');
                            } catch (_) {}
                        }
                    }
                }
                // --- ハート表示 & reproduction logic ---
                // 両者が距離1以内＆友好度60以上でハート表示。もし既にlovePhaseが'showing'かつ
                // loveTimerが<=0ならreproduceを先に実行する（timerリセットを防ぐため）。
                const dist = Math.abs(this.gridPos.x - partner.gridPos.x) + Math.abs(this.gridPos.y - partner.gridPos.y) + Math.abs(this.gridPos.z - partner.gridPos.z);

                const loveAffinityThreshold = (typeof window !== 'undefined' && window.reproduceAffinityThreshold !== undefined)
                    ? Number(window.reproduceAffinityThreshold)
                    : 60;

                // If timer expired while still in socializing and conditions met, reproduce first
                if (this.loveTimer <= 0 && this.lovePhase === 'showing' && affinity >= loveAffinityThreshold &&
                    this.needs.hunger > 15 && partner.needs.hunger > 15) {
                    const pressureGateOpen = this.shouldAttemptReproductionWith(partner);
                    // per-pair cooldown check (only gate — no permanent one-child-per-pair lock)
                    const _pairKey2 = `${Math.min(this.id, partner.id)}-${Math.max(this.id, partner.id)}`;
                    if (!window._pairReproTimestamps) window._pairReproTimestamps = new Map();
                    const _pairLast2 = window._pairReproTimestamps.get(_pairKey2) || 0;
                    const _pairNow2 = (typeof window !== 'undefined' && window._simTick !== undefined) ? window._simTick * 0.25 : Date.now() / 1000;
                    const _cooldown2 = window.pairReproductionCooldownSeconds || 60;
                    if (pressureGateOpen && (_pairLast2 === 0 || (_pairNow2 - _pairLast2) >= _cooldown2)) {
                        // 繁殖年齢ウィンドウ: 寿命の minReproductionAgeRatio 未満なら繁殖不可
                        const _minAgeRatio = (typeof window !== 'undefined' && window.minReproductionAgeRatio !== undefined) ? window.minReproductionAgeRatio : 0.2;
                        const _lifespan = this.lifespan || (typeof window !== 'undefined' && window.characterLifespan) || 240;
                        const _partnerLifespan = partner.lifespan || _lifespan;
                        if ((this.age / _lifespan) < _minAgeRatio || (partner.age / _partnerLifespan) < _minAgeRatio) {
                            // too young — skip silently
                        } else {
                        if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[LOVE] ${this.id} loveTimer expired, reproducing with ${partner.id}, affinity=${(affinity||0).toFixed ? affinity.toFixed(1) : affinity}`); } catch(e){} }
                        this.reproduceWith && this.reproduceWith(partner);
                        window._pairReproTimestamps.set(_pairKey2, _pairNow2);
                        const resetVal = (typeof window !== 'undefined' && window.affinityResetAfterReproduce !== undefined) ? window.affinityResetAfterReproduce : 42;
                        this.relationships.set(partner.id, resetVal);
                        partner.relationships.set(this.id, resetVal);
                        this.lovePhase = 'completed';
                        partner.lovePhase = 'completed';
                        } // end age gate
                    }
                }

                if (dist <= Math.max(1, nearbyRadius) && affinity >= socialAnchorAffinity) {
                    this._socialAnchorId = partner.id;
                    partner._socialAnchorId = this.id;
                    Character.markGroupsDirty(activeChars);
                }

                // Set or refresh heart display if in proximity and affinity high enough
                if (dist <= 1 && affinity >= loveAffinityThreshold) {
                    // Only start the timer if it's not currently 'showing'
                    if (this.loveTimer <= 0 && this.lovePhase !== 'showing') {
                        this.loveTimer = 3.0; // 3 seconds showing
                        this.lovePhase = 'showing';
                        // persist partner id so expiry logic can find the partner even if action cleared
                        this._lovePartnerId = partner.id;
                        Character.markGroupsDirty(activeChars);
                        if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[LOVE] ${this.id} started loveTimer with partner ${partner.id}, affinity=${(affinity||0).toFixed ? affinity.toFixed(1) : affinity}`); } catch(e){} }
                    }
                    if (partner.loveTimer <= 0 && partner.lovePhase !== 'showing') {
                        partner.loveTimer = 3.0;
                        partner.lovePhase = 'showing';
                        partner._lovePartnerId = this.id;
                        Character.markGroupsDirty(activeChars);
                        if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[LOVE] ${partner.id} started loveTimer with partner ${this.id}, affinity=${(affinity||0).toFixed ? affinity.toFixed(1) : affinity}`); } catch(e){} }
                    }
                }
            } else if (partner) {
                this.state = 'idle';
                this.action = null;
            } else {
                this.state = 'idle';
                this.action = null;
            }
            // Let strong conversations continue until the tie reaches the bonded tier.
            const currentAffinity = this.relationships.get(partner?.id) || 0;
            if(this.needs.social >= 100 && currentAffinity >= socializeCompletionAffinity) {
                this.state = 'idle';
            }
        }
        // Death condition (旧: hunger <= -10 はclipにより到達不能だったため上部のstarvationTimerに移行)
        // starvation death is now handled above via _starvationTimer
        // --- 行動決定 ---
        if (this.state === 'idle') {
            // While inside home, just rest — don't invoke AI to avoid assigning DESTROY_BLOCK etc.
            if (this._homeAbsorb && (this._homeAbsorb.phase === 'inside' || this._homeAbsorb.phase === 'entering')) {
                this.state = 'resting';
            } else {
                this.actionCooldown -= deltaTime;
                if (this.actionCooldown <= 0) this.decideNextAction && this.decideNextAction(isNight);
            }
        }
        // moving状態でも定期的にactionCooldownを減少させ、必要に応じて新しいアクションを決定
        else if (this.state === 'moving') {
            this.actionCooldown -= deltaTime;
            if (this.actionCooldown <= 0) {
                const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
                const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
                const urgentNeeds = (this.needs.hunger <= (hungerEmergency + 6) || this.needs.energy <= (energyEmergency + 6));
                const interruptibleMove = !this.action || ['WANDER', 'SOCIALIZE'].includes(this.action.type);
                if (urgentNeeds && interruptibleMove) {
                    this.clearNavigationState();
                    this.state = 'idle';
                    this.action = null;
                    this.actionCooldown = 0.2;
                    this.decideNextAction && this.decideNextAction(isNight);
                }

                // 重要なアクション実行中は新しいアクション決定を控える
                const now = Date.now();
                const isImportantActionProtected = this._lastImportantActionTime && (now - this._lastImportantActionTime < 3000); // 3秒間保護
                const stallMs = (typeof window !== 'undefined' && window.movingReplanStallMs !== undefined) ? Number(window.movingReplanStallMs) : 2500;
                const noRecentProgress = !this._lastMoveProgressTime || (now - this._lastMoveProgressTime) > stallMs;
                if (this.state === 'moving' && !isImportantActionProtected && noRecentProgress) {
                    // Move replan only when stalled, otherwise keep current target to avoid tremble.
                    this.actionCooldown = 1.2;
                    this.decideNextAction && this.decideNextAction(isNight);
                } else if (this.state === 'moving') {
                    this.actionCooldown = 1.0;
                }
            }
        }
        // working状態では作業完了まで新しいアクション決定を控える
        else if (this.state === 'working') {
            this.actionCooldown -= deltaTime;
            if (this.actionCooldown <= 0) {
                // 作業状態では頻繁にAI呼び出しをしない（5秒間隔）
                this.actionCooldown = 5.0;
                // 重要なアクションが進行中でなければ新しいアクションを決定
                if (!this.action || !['BUILD_HOME', 'CHOP_WOOD', 'DESTROY_BLOCK'].includes(this.action.type)) {
                    this.decideNextAction && this.decideNextAction(isNight);
                }
            }
        }
        // SOCIALIZE状態中は、極端に緊急でない限りAI上書きを防ぐ
        else if (this.state === 'socializing') {
            // 餓死寸前（hunger <= 5）または極度の疲労（energy <= 5）の場合のみ中断
            const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
            const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
            if (this.needs.hunger <= hungerEmergency || this.needs.energy <= energyEmergency) {
                this.state = 'idle';
                this.action = null;
                this.actionCooldown = 0.1;
                // パートナーにも中断を通知
                const partner = this.action?.target;
                if (partner && partner.state === 'socializing') {
                    partner.state = 'idle';
                    partner.action = null;
                    partner.actionCooldown = 0.1;
                }
            }
        }
        if (this.state === 'moving') this.updateMovement(deltaTime);
        this.updateAnimations(deltaTime);
        // Age all characters (used for both maturity and lifespan)
        this.age += deltaTime;
        // Child aging: mature when reaching maturityAge
        if (this.isChild) {
            if (this.age >= (this.maturityAge || 60)) {
                // mature: restore movement, scale, and clear child flag
                this.isChild = false;
                if (typeof this._preChildMovementSpeed === 'number') this.movementSpeed = this._preChildMovementSpeed;
                if (this.mesh && this.mesh.scale) this.mesh.scale.set(1,1,1);
                if (this.body && this.body.scale) this.body.scale.set(1,1,1);
                if (this.head && this.head.scale) this.head.scale.set(1,1,1);
                if (this.shadowMesh && this.shadowMesh.scale) this.shadowMesh.scale.multiplyScalar(1.3333);
                // Growth visual + sound — the maturity moment was previously a silent,
                // instant scale-snap with no in-game feedback (only a DEBUG_MODE log).
                // The screen-space particle is easy to miss (small, 1.6s, tied to one
                // character among many) — also log it to the Timeline so the moment is
                // confirmable independent of whether anyone was looking at the right spot.
                try {
                    const _gsp = this.getScreenPosition ? this.getScreenPosition() : null;
                    if (_gsp) spawnScreenEffect(_gsp.x, _gsp.y, 'grow');
                } catch (_) {}
                playSound('grow');
                if (typeof window !== 'undefined' && typeof window.logChronicleEvent === 'function') {
                    try { window.logChronicleEvent('🌟', `#${this.id} grew up (gen${Number(this.generation || 0)})`, 'grow'); } catch (_) {}
                }
                if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[GROW] ${this.id} matured after ${Math.round(this.age)}s`); } catch(e){} }
            }
        }
        // Natural lifespan: adults die of old age, making room for offspring
        if (!this.isChild && this.state !== 'dead') {
            const lifespan = this.getEffectiveLifespan();
            if (this.age >= lifespan) {
                if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[LIFESPAN] ${this.id} died of old age (${Math.round(this.age)}s, gen=${this.generation})`); } catch(e){} }
                this.die('old_age');
                return;
            }
        }
        // --- griefState tick-down (seconds, like loveTimer) ---
        if (this._griefState && this._griefState.remainingSeconds > 0) {
            this._griefState.remainingSeconds -= deltaTime;
            if (this._griefState.remainingSeconds <= 0) this._griefState = null;
        }

        // --- Pregnancy: count down to birth ---
        if (this._pregnant && this._pendingBabyGenes) {
            this._pregnancyTimer -= deltaTime;
            if (this._pregnancyTimer <= 0) {
                try { this._giveBirth(); } catch (_be) { /* birth error — non-fatal */ this._pregnant = false; this._pendingBabyGenes = null; }
            }
        }
        // --- Parental investment: slow drift toward newborn for ~20s after birth ---
        if (this._parentalTimer > 0) {
            this._parentalTimer -= deltaTime;
            if (this._parentalTimer > 0 && this._lastChildId && this.state === 'idle') {
                const _allChars = (typeof window !== 'undefined' && window.characters)
                    ? window.characters : (typeof characters !== 'undefined' ? characters : []);
                const _child = _allChars.find(c => c && c.id === this._lastChildId && c.state !== 'dead');
                if (_child) {
                    const _d = Math.abs(this.gridPos.x - _child.gridPos.x) + Math.abs(this.gridPos.z - _child.gridPos.z);
                    if (_d > 2) {
                        const waypoint = this.pickLocalWaypointToward(_child.gridPos) || _child.gridPos;
                        this.setNextAction('WANDER', null, waypoint);
                    }
                }
            }
        }

        // --- Home absorption animation tick ---
        // Duration 0.5s (entering/leaving); characters snap invisible while 'inside'.
        const ABSORB_DUR = 0.5;
        const _baseScale = this._golemScaleX || this._humanScaleX || 1;
        const _shouldBeInside = this.homePosition
            && !this.isChild
            && (isNight || !!(typeof window !== 'undefined' && window._isRaining));

        // Trigger: enter home when resting at night/rain AND near homePosition (≤3 tiles)
        if (_shouldBeInside && !this._homeAbsorb && this.state === 'resting') {
            const _hp = this.homePosition;
            const _homeDist = Math.abs(this.gridPos.x - _hp.x) + Math.abs(this.gridPos.z - _hp.z);
            if (_homeDist <= 3) {
                this._homeAbsorb = { phase: 'entering', timer: 0 };
                playSound('enter_home');
            }
        }
        // Trigger: leave home when it's daytime and not raining, while still inside
        // Also force-release on survival emergency so characters don't starve/crash while invisible.
        // Thresholds are set above the AI's shelter-entry gates (hunger>20, energy>emergency+6)
        // so characters leave home before the next shelter decision re-traps them.
        const _survivalEmergency = this.needs
            && (this.needs.hunger < 25 || this.needs.energy < 15);
        if (this._homeAbsorb && this._homeAbsorb.phase === 'inside'
            && (!_shouldBeInside || _survivalEmergency)) {
            this._homeAbsorb = { phase: 'leaving', timer: 0 };
            if (this.mesh) this.mesh.visible = true;
            playSound('leave_home');
        }
        // Animate entering: scale 1→0, then hide
        if (this._homeAbsorb && this._homeAbsorb.phase === 'entering') {
            this._homeAbsorb.timer += deltaTime / ABSORB_DUR;
            const t = Math.min(1, this._homeAbsorb.timer);
            if (this.mesh) this.mesh.scale.setScalar(Math.max(0.02, (1 - t) * _baseScale));
            if (t >= 1) {
                if (this.mesh) { this.mesh.visible = false; this.mesh.scale.setScalar(_baseScale); }
                this._homeAbsorb = { phase: 'inside', timer: 0 };
            }
        }
        // Animate leaving: unhide + scale 0→1
        if (this._homeAbsorb && this._homeAbsorb.phase === 'leaving') {
            this._homeAbsorb.timer += deltaTime / ABSORB_DUR;
            const t = Math.min(1, this._homeAbsorb.timer);
            if (this.mesh) {
                if (!this.mesh.visible) this.mesh.visible = true;
                this.mesh.scale.setScalar(Math.min(_baseScale, t * _baseScale));
            }
            if (t >= 1) {
                if (this.mesh) this.mesh.scale.setScalar(_baseScale);
                this._homeAbsorb = null;
            }
        }
        // If character dies or loses home while inside, restore visibility
        if (this._homeAbsorb && this._homeAbsorb.phase === 'inside' && this.state === 'dead') {
            if (this.mesh) { this.mesh.visible = true; this.mesh.scale.setScalar(_baseScale); }
            this._homeAbsorb = null;
        }

        // --- loveTimer減少 ---
        if (this.loveTimer > 0) {
            const prev = this.loveTimer;
            this.loveTimer -= deltaTime;
            if (this.loveTimer < 0) {
                this.loveTimer = 0;
                // debug: loveTimer expired — print context to diagnose reproduction issues
                try {
                    // prefer persisted partner id but fallback to current action target
                    const partnerId = this._lovePartnerId || (this.action && this.action.target ? this.action.target.id : null);
                    const affinity = partnerId ? (this.relationships.get(partnerId) || 0) : null;
                    if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} expired (prev=${prev.toFixed(2)}). lovePhase=${this.lovePhase} state=${this.state} partner=${partnerId} affinity=${affinity}`);

                    // Attempt reproduction if conditions met and partner still exists
                    if (partnerId && affinity >= ((typeof window !== 'undefined' && window.reproduceAffinityThreshold !== undefined) ? window.reproduceAffinityThreshold : 60)) {
                        const chars = (typeof window !== 'undefined' && window.characters) ? window.characters : (typeof characters !== 'undefined' ? characters : []);
                        const partner = chars.find(c => c.id === partnerId);
                        if (partner) {
                            // allow reproduction if partner is socializing OR still showing love OR physically adjacent
                            const prox = Math.abs(this.gridPos.x - partner.gridPos.x) + Math.abs(this.gridPos.y - partner.gridPos.y) + Math.abs(this.gridPos.z - partner.gridPos.z);
                            const partnerShowingLove = (partner.lovePhase === 'showing' || (partner.loveTimer && partner.loveTimer > 0));
                            if (partner.state === 'socializing' || partnerShowingLove || prox <= 1) {
                                // per-pair cooldown — only gate, no permanent one-child lock
                                if (!window._pairReproTimestamps) window._pairReproTimestamps = new Map();
                                if (window.pairReproductionCooldownSeconds === undefined) window.pairReproductionCooldownSeconds = 60;
                                const a = Math.min(this.id, partner.id);
                                const b = Math.max(this.id, partner.id);
                                const key = `${a}-${b}`;
                                const last = window._pairReproTimestamps.get(key) || 0;
                                const now = (typeof window !== 'undefined' && window._simTick !== undefined) ? window._simTick * 0.25 : Date.now() / 1000;
                                const left = Math.max(0, Math.ceil(window.pairReproductionCooldownSeconds - (now - last)));
                                if (last > 0 && (now - last) < window.pairReproductionCooldownSeconds) {
                                    if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[REPRO-PAIR] ${this.id}-${partner.id} blocked: cooldown active (${left}s left)`);
                                } else {
                                    // 繁殖年齢ウィンドウ
                                    const _minAgeRatio2 = (typeof window !== 'undefined' && window.minReproductionAgeRatio !== undefined) ? window.minReproductionAgeRatio : 0.2;
                                    const _ls2 = this.lifespan || (typeof window !== 'undefined' && window.characterLifespan) || 240;
                                    const _pls2 = partner.lifespan || _ls2;
                                    if ((this.age / _ls2) < _minAgeRatio2 || (partner.age / _pls2) < _minAgeRatio2) {
                                        if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} reproduce skipped: too young (ageRatio=${(this.age/_ls2).toFixed(2)} partnerRatio=${(partner.age/_pls2).toFixed(2)} min=${_minAgeRatio2})`);
                                    } else if (this.needs.hunger <= 15 || partner.needs.hunger <= 15) {
                                        if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} reproduce skipped: hunger crisis (self=${this.needs.hunger.toFixed(1)} partner=${partner.needs.hunger.toFixed(1)})`);
                                    } else if (!this.shouldAttemptReproductionWith(partner)) {
                                        const ctx = this._lastReproductionBlockInfo || this.getReproductionReadiness(partner);
                                        if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} reproduce skipped: district pressure high (pressure=${(ctx.socialPressure || 0).toFixed(2)} readiness=${(ctx.readiness || 0).toFixed(2)})`);
                                    } else {
                                    if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} attempting reproduceWith partner ${partner.id} (prox=${prox} state=${partner.state} partnerLove=${partner.lovePhase})`);
                                    this.reproduceWith && this.reproduceWith(partner);
                                    window._pairReproTimestamps.set(key, now);
                                    const resetVal = (typeof window !== 'undefined' && window.affinityResetAfterReproduce !== undefined) ? window.affinityResetAfterReproduce : 42;
                                    this.relationships.set(partner.id, resetVal);
                                    partner.relationships.set(this.id, resetVal);
                                    this.lovePhase = 'completed';
                                    partner.lovePhase = 'completed';
                                    } // end age gate
                                }
                            } else {
                                if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} reproduce skipped: partner exists but not socializing/nearby (state=${partner.state} prox=${prox} lovePhase=${partner.lovePhase})`);
                            }
                        } else {
                            if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[LOVE-TIMER] ${this.id} reproduce skipped: partner not found or not socializing`);
                        }
                    }
                } catch (e) {}
                // SOCIALIZE状態終了時にlovePhaseをリセット
                if (this.state !== 'socializing') {
                    this.lovePhase = null;
                }
            }
        }
        this.updateThoughtBubble(isNight, camera);

        // --- Stall detection and optional auto-recovery ---
        try {
            // config via window for runtime tuning
            const maxCooldown = (typeof window !== 'undefined' && window.maxActionCooldown !== undefined) ? window.maxActionCooldown : 8;
            const recoverCooldown = (typeof window !== 'undefined' && window.recoverActionCooldown !== undefined) ? window.recoverActionCooldown : 0.5;
            const autoRecover = (typeof window !== 'undefined' && window.autoRecoverStall !== undefined) ? window.autoRecoverStall : true;

            if (!this._stallState) this._stallState = { logged: false, cooldownLogged: false };

            // Only treat long cooldowns as stalls when the character isn't intentionally in a long-blocking state
            // e.g., working / meeting / resting are expected to have longer actionCooldown values
            const stallEligibleStates = new Set(['idle', 'moving', 'socializing', 'confused']);
            const isEligibleForStall = stallEligibleStates.has(this.state);

            // Diagnostic: if actionCooldown is very large, log once to help track where it's coming from
            const bigThreshold = maxCooldown * 2;
            if (this.actionCooldown && this.actionCooldown > bigThreshold && !this._stallState.cooldownLogged) {
                console.warn(`[ACTION-COOLDOWN] Char ${this.id} unusually large actionCooldown=${(this.actionCooldown||0).toFixed(2)} state=${this.state} action=${this.action?this.action.type:'-'} pathLen=${this.path?this.path.length:0}`);
                this._stallState.cooldownLogged = true;
            }
            if (this.actionCooldown && this.actionCooldown <= maxCooldown && this._stallState.cooldownLogged) {
                // reset the one-time diagnostic when cooldown returns to normal
                this._stallState.cooldownLogged = false;
            }

            if ((this.actionCooldown && this.actionCooldown > maxCooldown && isEligibleForStall) || (this._microPauseTimer && this._microPauseTimer > 1.2)) {
                if (!this._stallState.logged) {
                    console.warn(`[STALL] Char ${this.id} appears stalled: state=${this.state} actionCooldown=${(this.actionCooldown||0).toFixed(2)} microPause=${(this._microPauseTimer||0).toFixed(2)} pathLen=${this.path?this.path.length:0}`);
                    try {
                        if (typeof window !== 'undefined' && window.simTestMode && window.__simTelemetry && typeof window.__simTelemetry.addEvent === 'function') {
                            window.__simTelemetry.addEvent({
                                t: Date.now(),
                                id: this.id,
                                kind: 'stall-detected',
                                state: this.state,
                                action: this.action ? this.action.type : null,
                                actionCooldown: Number(this.actionCooldown || 0),
                                microPause: Number(this._microPauseTimer || 0),
                                pathLen: this.path ? this.path.length : 0,
                                needs: {
                                    hunger: Number(this.needs?.hunger || 0),
                                    energy: Number(this.needs?.energy || 0),
                                    safety: Number(this.needs?.safety || 0),
                                    social: Number(this.needs?.social || 0)
                                }
                            });
                        }
                    } catch (e) {}
                    this._stallState.logged = true;
                }
                if (autoRecover && isEligibleForStall) {
                    // nudge recovery: lower cooldown and force AI decision
                    this.actionCooldown = recoverCooldown;
                    // clear micro pause so movement can resume
                    this._microPauseTimer = 0;
                    // reset some stuck counters to allow rescue logic to operate again
                    this.bfsFailCount = 0;
                    if (this.state !== 'dead') {
                        try { this.decideNextAction && this.decideNextAction(isNight); } catch (e) {}
                    }
                }
            } else if (this._stallState.logged) {
                if (typeof window !== 'undefined' && window.DEBUG_MODE) console.log(`[STALL] Char ${this.id} recovered: actionCooldown=${(this.actionCooldown||0).toFixed(2)}`);
                try {
                    if (typeof window !== 'undefined' && window.simTestMode && window.__simTelemetry && typeof window.__simTelemetry.addEvent === 'function') {
                        window.__simTelemetry.addEvent({
                            t: Date.now(),
                            id: this.id,
                            kind: 'stall-recovered',
                            state: this.state,
                            action: this.action ? this.action.type : null,
                            actionCooldown: Number(this.actionCooldown || 0),
                            microPause: Number(this._microPauseTimer || 0)
                        });
                    }
                } catch (e) {}
                this._stallState.logged = false;
            }
        } catch (e) {}

        // Telemetry sampling for reproducible jitter/stall analysis
        try {
            if (typeof window !== 'undefined' && window.simTestMode && window.__simTelemetry && typeof window.__simTelemetry.addSample === 'function') {
                const intervalMs = (window.simTelemetryConfig && window.simTelemetryConfig.sampleIntervalMs) ? Number(window.simTelemetryConfig.sampleIntervalMs) : 1000;
                const now = Date.now();
                const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
                const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;
                const maxActionCooldown = (typeof window !== 'undefined' && window.maxActionCooldown !== undefined) ? Number(window.maxActionCooldown) : 8;
                const actionType = this.action ? this.action.type : null;
                // Keep transitions semantic (state/action changes) to avoid per-step coordinate event floods.
                const actionKey = `${this.state}|${actionType || '-'}`;
                if (this._telemetryLastActionKey !== actionKey) {
                    window.__simTelemetry.addEvent({
                        t: now,
                        id: this.id,
                        kind: 'action-transition',
                        from: this._telemetryLastActionKey || null,
                        to: actionKey,
                        state: this.state,
                        action: actionType,
                        target: this.targetPos ? { x: this.targetPos.x, y: this.targetPos.y, z: this.targetPos.z } : null,
                        needs: {
                            hunger: Number(this.needs?.hunger || 0),
                            energy: Number(this.needs?.energy || 0),
                            safety: Number(this.needs?.safety || 0),
                            social: Number(this.needs?.social || 0)
                        }
                    });
                    this._telemetryLastActionKey = actionKey;
                }
                if (!this._telemetryNextAt) this._telemetryNextAt = now;
                if (now >= this._telemetryNextAt) {
                    const lifespan = this.getEffectiveLifespan();
                    const inventoryCount = Array.isArray(this.inventory) ? this.inventory.filter(Boolean).length : 0;
                    const telemetryBucket = Math.floor(now / Math.max(200, intervalMs));
                    if (window.__telemetryAliveByIdBucket !== telemetryBucket) {
                        window.__telemetryAliveByIdBucket = telemetryBucket;
                        window.__telemetryAliveById = new Map(
                            (Array.isArray(window.characters) ? window.characters : [])
                                .filter(c => c && c.state !== 'dead')
                                .map(c => [String(c.id), c])
                        );
                    }
                    const telemetryAliveById = window.__telemetryAliveById instanceof Map
                        ? window.__telemetryAliveById
                        : new Map();
                    const homeDistance = this.homePosition
                        ? (Math.abs((this.gridPos?.x || 0) - this.homePosition.x)
                            + Math.abs((this.gridPos?.y || 0) - this.homePosition.y)
                            + Math.abs((this.gridPos?.z || 0) - this.homePosition.z))
                        : null;
                    window.__simTelemetry.addSample({
                        t: now,
                        id: this.id,
                        state: this.state,
                        mood: this.mood,
                        role: this.role || 'worker',
                        groupId: this.groupId || null,
                        generation: Number(this.generation || 0),
                        isChild: !!this.isChild,
                        lifeStage: this.getLifeStage ? this.getLifeStage() : (!!this.isChild ? 'child' : 'adult'),
                        age: Number(this.age || 0),
                        lifespan: lifespan,
                        lifeRatio: Number(this.getLifeRatio().toFixed(4)),
                        action: actionType,
                        pos: { x: this.gridPos.x, y: this.gridPos.y, z: this.gridPos.z },
                        target: this.targetPos ? { x: this.targetPos.x, y: this.targetPos.y, z: this.targetPos.z } : null,
                        pathLen: this.path ? this.path.length : 0,
                        actionCooldown: Number(this.actionCooldown || 0),
                        microPause: Number(this._microPauseTimer || 0),
                        blockedRetry: Number(this._blockedRetryCount || 0),
                        bfsFailCount: Number(this.bfsFailCount || 0),
                        moveDistance: Number(this.moveDistance || 0),
                        foodSeekFailed: this._lastFoodSeekFailed === true,
                        foodSeekBlocked: this._lastFoodSeekFailed === true && this._lastFoodSeekHadCandidates === true,
                        needs: {
                            hunger: Number(this.needs?.hunger || 0),
                            energy: Number(this.needs?.energy || 0),
                            safety: Number(this.needs?.safety || 0),
                            social: Number(this.needs?.social || 0)
                        },
                        personality: {
                            bravery:          Number(this.personality?.bravery          || 0),
                            diligence:        Number(this.personality?.diligence        || 0),
                            sociality:        Number(this.personality?.sociality        || 0),
                            curiosity:        Number(this.personality?.curiosity        || 0),
                            resourcefulness:  Number(this.personality?.resourcefulness  || 0),
                            resilience:       Number(this.personality?.resilience       || 0)
                        },
                        social: (() => {
                            const rels = this.relationships;
                            const gId = this.groupId || null;
                            const gSize = gId && Array.isArray(window.characters)
                                ? window.characters.filter(c => c.groupId === gId && c.state !== 'dead').length
                                : 1;
                            if (!(rels instanceof Map) || rels.size === 0) {
                                return {
                                    relationshipCount: 0,
                                    avgAffinity: 0,
                                    groupSize: gSize,
                                    bondedCount: 0,
                                    allyCount: 0,
                                    nearbySupport: 0,
                                    supportScore: 0
                                };
                            }
                            const values = Array.from(rels.values()).map(Number).filter(Number.isFinite);
                            const avg = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
                            const allyThreshold = (typeof window !== 'undefined' && window.allyAffinityThreshold !== undefined) ? Number(window.allyAffinityThreshold) : 60;
                            const bondedThreshold = (typeof window !== 'undefined' && window.bondedAffinityThreshold !== undefined) ? Number(window.bondedAffinityThreshold) : 80;
                            const nearbyRadius = (typeof window !== 'undefined' && window.nearbySupportRadius !== undefined) ? Number(window.nearbySupportRadius) : 3;
                            const bondedWeight = (typeof window !== 'undefined' && window.supportBondedWeight !== undefined) ? Number(window.supportBondedWeight) : 0.24;
                            const allyWeight = (typeof window !== 'undefined' && window.supportAllyWeight !== undefined) ? Number(window.supportAllyWeight) : 0.12;
                            const nearbyWeight = (typeof window !== 'undefined' && window.supportNearbyWeight !== undefined) ? Number(window.supportNearbyWeight) : 0.10;
                            const topAffinityWeight = (typeof window !== 'undefined' && window.supportTopAffinityWeight !== undefined) ? Number(window.supportTopAffinityWeight) : 0.22;
                            let nearbySupport = 0;
                            for (const [otherId, rawAffinity] of rels.entries()) {
                                const affinity = Number(rawAffinity || 0);
                                if (affinity < allyThreshold) continue;
                                const other = telemetryAliveById.get(String(otherId));
                                if (!other?.gridPos || !this.gridPos) continue;
                                const dist = Math.abs(this.gridPos.x - other.gridPos.x) + Math.abs(this.gridPos.y - other.gridPos.y) + Math.abs(this.gridPos.z - other.gridPos.z);
                                if (dist <= nearbyRadius) nearbySupport += 1;
                            }
                            const bondedCount = values.filter(v => v >= bondedThreshold).length;
                            const allyCount = values.filter(v => v >= allyThreshold).length;
                            const topAffinity = values.length ? Math.max(...values) : 0;
                            const supportScore = Math.max(0, Math.min(1,
                                (bondedCount * bondedWeight) +
                                (allyCount * allyWeight) +
                                (nearbySupport * nearbyWeight) +
                                Math.min(topAffinityWeight, (topAffinity / 100) * topAffinityWeight)
                            ));
                            return {
                                relationshipCount: values.length,
                                avgAffinity: Number(avg.toFixed(2)),
                                groupSize: gSize,
                                bondedCount,
                                allyCount,
                                nearbySupport,
                                supportScore: Number(supportScore.toFixed(2))
                            };
                        })(),
                        home: {
                            hasHome: !!this.homePosition,
                            provisional: !!this.provisionalHome,
                            distance: homeDistance
                        },
                        nearEnemy: !!this._nearEnemy,
                        biology: {
                            fatReserve:      Number(this.fatReserve  || 0),
                            diseaseState:    this._diseaseState || 'susceptible',
                            pregnant:        !!this._pregnant,
                            pregnancyTimer:  this._pregnant ? Number(this._pregnancyTimer || 0) : 0,
                            coldExposed:     !!this._coldExposed,
                            dangerSiteCount: this._dangerMemory ? this._dangerMemory.size : 0
                        },
                        inventory: {
                            count: inventoryCount,
                            hasTool: Array.isArray(this.inventory) ? this.inventory.includes('STONE_TOOL') : false,
                            hasWood: Array.isArray(this.inventory) ? this.inventory.includes('WOOD_LOG') : false
                        },
                        decisionPressure: {
                            hungerEmergency,
                            energyEmergency,
                            lowHunger: Number(this.needs?.hunger || 0) <= hungerEmergency,
                            lowEnergy: Number(this.needs?.energy || 0) <= energyEmergency,
                            stallLike: (Number(this.actionCooldown || 0) > maxActionCooldown) || (Number(this._microPauseTimer || 0) > 1.2)
                        },
                        movement: {
                            effectiveSpeed: Number(this._lastEffectiveSpeed || 0),
                            bfsCalls: Number(this._bfsCallCount || 0),
                            bfsNodesExpanded: Number(this._bfsNodesExpandedTotal || 0),
                            bfsBudgetHits: Number(this._bfsBudgetHitCount || 0),
                            bfsPartialPaths: Number(this._bfsPartialPathCount || 0),
                            blockedRetries: Number(this._totalBlockedRetries || 0),
                            replans: Number(this._totalReplans || 0),
                            foodTrips: Number(this._foodTripCount || 0),
                            foodTripsAbandoned: Number(this._foodTripAbandonedCount || 0),
                            foodTripTimeSum: Number(this._foodTripTimeSum || 0),
                            wanderTrips: Number(this._wanderTripCount || 0),
                            wanderStraightnessSum: Number(this._wanderStraightnessSum || 0),
                            purposefulTrips: Number(this._purposefulTripCount || 0),
                            purposefulStraightnessSum: Number(this._purposefulStraightnessSum || 0)
                        },
                        culture: {
                            forage: Number(this.adaptiveTendencies?.forage || 0),
                            rest: Number(this.adaptiveTendencies?.rest || 0),
                            social: Number(this.adaptiveTendencies?.social || 0),
                            explore: Number(this.adaptiveTendencies?.explore || 0),
                            imitations: Number(this._habitImitations || 0)
                        }
                    });
                    this._telemetryNextAt = now + Math.max(200, intervalMs);
                }
            }
        } catch (e) {}

    }

    die(cause = 'unknown') {
        if (this._deathHandled || this.state === 'dead') return;
        this._deathHandled = true;
        this.releaseCurrentActionReservation();
        Character.releaseReservationsByOwner(this.id);
        this.releaseReservedSidestep();
        this.state = 'dead';
        playSound('death');

        // Death visual effect — CSS animation, zero per-frame cost
        try {
            const _dsp = this.getScreenPosition ? this.getScreenPosition() : null;
            if (_dsp) spawnScreenEffect(_dsp.x, _dsp.y, 'death');
        } catch (_) {}

        try {
            if (typeof window !== 'undefined' && typeof window.recordPopulationDeath === 'function') {
                window.recordPopulationDeath({
                    id: this.id,
                    cause,
                    age: Number(this.age || 0),
                    generation: Number(this.generation || 0),
                    wasChild: !!this.isChild
                });
            }
            if (typeof window !== 'undefined' && window.simTestMode && window.__simTelemetry && typeof window.__simTelemetry.addEvent === 'function') {
                window.__simTelemetry.addEvent({
                    t: Date.now(),
                    id: this.id,
                    kind: 'death',
                    cause,
                    state: this.state,
                    action: this.action ? this.action.type : null,
                    generation: Number(this.generation || 0),
                    age: Number(this.age || 0),
                    needs: {
                        hunger: Number(this.needs?.hunger || 0),
                        energy: Number(this.needs?.energy || 0),
                        safety: Number(this.needs?.safety || 0),
                        social: Number(this.needs?.social || 0)
                    }
                });
            }
        } catch (e) {}

        // --- Death Record tombstone: persist lightweight snapshot before instance is discarded ---
        try {
            if (typeof window !== 'undefined') {
                if (!window.__deathRecords) window.__deathRecords = [];
                window.__deathRecords.push({
                    id: this.id,
                    t: Date.now(),
                    generation: Number(this.generation || 0),
                    ageAtDeath: Number(this.age || 0),
                    lifespan: Number(this.getEffectiveLifespan ? this.getEffectiveLifespan() : 240),
                    cause,
                    lastAction: this.action ? this.action.type : (this.state || null),
                    traits: this.personality ? { ...this.personality } : {},
                    childCount: Number(this.childCount || 0),
                    parentIds: this.parentIds ?? null,
                    groupIdAtDeath: this.groupId ?? null,
                    finalNeeds: {
                        hunger: Number(this.needs?.hunger ?? 0),
                        energy: Number(this.needs?.energy ?? 0),
                        safety: Number(this.needs?.safety ?? 0),
                        social: Number(this.needs?.social ?? 0)
                    }
                });
                // Cap at 200 records (oldest dropped first)
                if (window.__deathRecords.length > 200) window.__deathRecords.shift();
            }
        } catch (e) {}

        // Death enriches the ground it happened on — bacteria/soil/nutrient cycle
        // feeding back into local fruit spawn rate. See addDecompositionSite() in
        // world.js for why this is pure data (+ a fading ground disc), not a
        // permanent object, in a world this small.
        try { addDecompositionSite(this.gridPos.x, this.gridPos.y, this.gridPos.z); } catch (e) {}

        // 死亡時に持ち物をワールドにドロップ
        if (this.inventory && this.inventory[0]) {
            const dropPos = { x: this.gridPos.x, y: this.gridPos.y - 1, z: this.gridPos.z };
            let dropBlock = null;
            if (this.inventory[0] === 'STONE_TOOL' && BLOCK_TYPES.STONE) {
                dropBlock = BLOCK_TYPES.STONE;
            } else if (this.inventory.some(item => item === 'WOOD_LOG') && BLOCK_TYPES.WOOD) {
                dropBlock = BLOCK_TYPES.WOOD;
            } else if (this.inventory[0] === 'FRUIT_ITEM' && BLOCK_TYPES.FRUIT) {
                dropBlock = BLOCK_TYPES.FRUIT;
            }
            if (dropBlock) {
                addBlock(dropPos.x, dropPos.y, dropPos.z, dropBlock);
            }
            this.inventory[0] = null;
            this.carriedItemMesh.visible = false;
        }
        // Charge Stone cleanup: remove stone at homePosition on death so it doesn't linger
        if (this.homePosition && typeof removeBlock === 'function') {
            const _hpKey = `${this.homePosition.x},${this.homePosition.y},${this.homePosition.z}`;
            const _hpVal = worldData.get(_hpKey);
            const _hpId = (_hpVal && typeof _hpVal === 'object') ? _hpVal.id : _hpVal;
            if (_hpId === BLOCK_TYPES.BED?.id) {
                removeBlock(this.homePosition.x, this.homePosition.y, this.homePosition.z);
            }
        }
        // シーンから削除
        if (this.scene && this.mesh) {
            this.scene.remove(this.mesh);
        }
        // 吹き出し削除
        if (this.thoughtBubble && this.thoughtBubble.parentNode) {
            this.thoughtBubble.parentNode.removeChild(this.thoughtBubble);
        }
        // キャラクター配列から削除
        if (typeof window !== 'undefined' && window.characters) {
            const idx = window.characters.findIndex(c => c.id === this.id);
            if (idx !== -1) window.characters.splice(idx, 1);
            // --- Group/leader re-detection after death ---
            Character.handleLeaderDeath(this, window.characters);
        } else if (typeof characters !== 'undefined') {
            const idx = characters.findIndex(c => c.id === this.id);
            if (idx !== -1) characters.splice(idx, 1);
            // --- Group/leader re-detection after death ---
            Character.handleLeaderDeath(this, characters);
        }
        // --- Clean up zombie references in living characters ---
        // _socialAnchorId pointing to a dead character causes needless pathfinding.
        // relationships entries for dead characters waste decay-loop iterations.
        // Close ties (affinity >= 65) enter a grief state — they show 😢 and
        // occasionally drift toward where the ally died.
        try {
            const _deadId = this.id;
            const _deadPos = { x: this.gridPos.x, y: this.gridPos.y, z: this.gridPos.z };
            const _allChars = (typeof window !== 'undefined' && window.characters)
                ? window.characters
                : (typeof characters !== 'undefined' ? characters : []);
            for (const _c of _allChars) {
                if (!_c || _c.state === 'dead') continue;
                if (_c._socialAnchorId === _deadId) _c._socialAnchorId = null;
                // Grief: read affinity BEFORE deleting the relationship
                const _aff = _c.relationships?.get(_deadId) ?? 0;
                if (_aff >= 65) {
                    // Duration: 30s (affinity 65) → 90s (affinity 100), scaled linearly
                    const _griefSec = 30 + (_aff - 65) * (60 / 35);
                    _c._griefState = {
                        deathPos: _deadPos,
                        intensity: Math.min(1, _aff / 100),
                        remainingSeconds: _griefSec,
                    };
                }
                // Danger memory: witnesses near the death site remember it as dangerous
                if (_aff > 0) {
                    const _wDist = Math.abs(_c.gridPos.x - _deadPos.x) + Math.abs(_c.gridPos.z - _deadPos.z);
                    if (_wDist <= 12 && _c._dangerMemory) {
                        _c._dangerMemory.set(`${_deadPos.x},${_deadPos.z}`, Date.now());
                    }
                }
                if (_c.relationships) _c.relationships.delete(_deadId);
            }
        } catch (_e) {}

        try {
            this.relationships?.clear?.();
            this._relationshipContactAt?.clear?.();
            this._knownFoodSpots?.clear?.();
            this._failedFoodTargets?.clear?.();
            this._busyFoodTargets?.clear?.();
            // Remove owned cells from global territory index
            if (this.ownedLand) {
                const globalMap = (typeof window !== 'undefined') ? window.worldTerritoryOwner : null;
                if (globalMap) {
                    for (const key of this.ownedLand) {
                        if (globalMap.get(key) === this.id) globalMap.delete(key);
                    }
                }
            }
            this.ownedLand?.clear?.();
            this._ownedLandQueue = [];
            // Prune stale contest cooldown entries for this character
            if (Character._landContestCooldowns) {
                const deadId = this.id;
                for (const pairKey of Character._landContestCooldowns.keys()) {
                    if (pairKey.startsWith(deadId + ':') || pairKey.endsWith(':' + deadId)) {
                        Character._landContestCooldowns.delete(pairKey);
                    }
                }
            }
            this.actionHistory = [];
            this._positionHistory = [];
            this._foodSearchCache = null;
            if (this._actionIconTimeout) clearTimeout(this._actionIconTimeout);
            if (this._scenePulseTimeout) clearTimeout(this._scenePulseTimeout);
            if (this._skullTimeout) clearTimeout(this._skullTimeout);
        } catch (_e) {}
        this.log('Character died and removed', { id: this.id, cause });
    }

    // リーダー死亡時の混乱: グループ全員をconfused状態にし一定時間後に再選出
    static handleLeaderDeath(deadChar, characters) {
        if (deadChar.role !== 'leader' || !deadChar.groupId) {
            Character.detectGroupsAndElectLeaders(characters);
            return;
        }
        // グループ全員をconfused状態に
        const group = characters.filter(c => c.groupId === deadChar.groupId);
        for (const char of group) {
            char.state = 'confused';
            char.actionCooldown = 2.5 + Math.random() * 2;
        }
        // 一定時間後にリーダー再選出
        setTimeout(() => {
            Character.detectGroupsAndElectLeaders(characters);
            for (const char of group) {
                if (char.state === 'confused') char.state = 'idle';
            }
        }, 2500 + Math.random() * 2000);
    }

    // Validate a computed path step-by-step for current passability and corner-cutting
    validatePath(path, options = {}) {
        if (!path || path.length === 0) return false;
        const ignoreOccupied = options.ignoreOccupied ?? this.shouldIgnoreDynamicOccupancy();
        // configurable lookahead: only validate the first N steps strictly
        const lookahead = (typeof window !== 'undefined' && window.pathValidateLookahead !== undefined) ? Number(window.pathValidateLookahead) : 8;
        const occupancyLookahead = (typeof window !== 'undefined' && window.pathOccupancyLookahead !== undefined) ? Number(window.pathOccupancyLookahead) : 2;
        let from = { ...this.gridPos };
        const stepsToCheck = Math.min(path.length, Math.max(1, lookahead));
        for (let i = 0; i < stepsToCheck; i++) {
            const step = path[i];
            // occupancy / passability check: consider block type passability rather than raw presence
            const key = `${step.x},${step.y},${step.z}`;
            const stepBlockId = worldData.get(key);
            if (!this.isBlockPassable(stepBlockId)) {
                try { if (typeof window !== 'undefined') {
                    window.pathInvalidationStats = window.pathInvalidationStats || { worldBlocked:0, occupied:0, cannotMove:0, cornerBlocked:0 };
                    window.pathInvalidationStats.worldBlocked++;
                }} catch(e){}
                return false;
            }

            // Avoid stepping into a cell occupied by another character/entity
            // Treat dynamic character occupancy as a near-term constraint only.
            // Checking too far ahead causes repath jitter when others are moving.
            if (!ignoreOccupied && i < occupancyLookahead && this.isOccupiedByOther(step.x, step.y, step.z)) {
                try { if (typeof window !== 'undefined') { window.pathInvalidationStats = window.pathInvalidationStats || { worldBlocked:0, occupied:0, cannotMove:0, cornerBlocked:0 }; window.pathInvalidationStats.occupied++; } } catch(e){}
                return false;
            }

            // basic can-move check
            const check = this.canMoveToPosition(step.x, step.y, step.z, from);
            if (!check.canMove) {
                try { if (typeof window !== 'undefined') { window.pathInvalidationStats = window.pathInvalidationStats || { worldBlocked:0, occupied:0, cannotMove:0, cornerBlocked:0 }; window.pathInvalidationStats.cannotMove++; } } catch(e){}
                return false;
            }

            // diagonal corner cutting: prevent moving diagonally between two blocked orthogonals
            if (this._isDiagonalCornerMoveBlocked(from, step, ignoreOccupied)) {
                try { if (typeof window !== 'undefined') { window.pathInvalidationStats = window.pathInvalidationStats || { worldBlocked:0, occupied:0, cannotMove:0, cornerBlocked:0 }; window.pathInvalidationStats.cornerBlocked++; } } catch(e){}
                return false;
            }

            from = { x: step.x, y: step.y, z: step.z };
        }

        // For steps beyond lookahead, assume they'll be checked later during movement.
        return true;
    }

    // Detect diagonal corner moves that would cut through solid corners
    _isDiagonalCornerMoveBlocked(from, to, ignoreOccupied = false) {
        const dx = to.x - from.x;
        const dz = to.z - from.z;
        // only consider pure horizontal diagonal (no vertical)
        if (Math.abs(dx) === 1 && Math.abs(dz) === 1 && to.y === from.y) {
            // orthogonal neighbours
            const key1 = `${from.x + dx},${from.y},${from.z}`;
            const key2 = `${from.x},${from.y},${from.z + dz}`;
            const b1Raw = worldData.get(key1);
            const b2Raw = worldData.get(key2);
            const blocked1 = (!this.isBlockPassable(b1Raw)) || (!ignoreOccupied && this.isOccupiedByOther(from.x + dx, from.y, from.z));
            const blocked2 = (!this.isBlockPassable(b2Raw)) || (!ignoreOccupied && this.isOccupiedByOther(from.x, from.y, from.z + dz));
            // if both orthogonals blocked, diagonal should be blocked
            if (blocked1 && blocked2) return true;
        }
        return false;
    }

    // Write-only per-path-segment straightness telemetry (Euclidean displacement / Euclidean path length
    // so cardinal and diagonal straight walks both score 1.0 without directional bias).
    _beginMovementTripTelemetry() {
        this._finishMovementTripTelemetry();
        if (!this.gridPos) return;
        this._activeTrip = {
            actionType: this.action?.type || 'NONE',
            startPos: { x: this.gridPos.x, y: this.gridPos.y, z: this.gridPos.z },
            steps: 0,
            pathDist: 0
        };
    }

    _finishMovementTripTelemetry() {
        const trip = this._activeTrip;
        if (!trip) return;
        this._activeTrip = null;
        if (trip.steps < 2 || trip.pathDist <= 0 || !this.gridPos) return;
        const dx = this.gridPos.x - trip.startPos.x;
        const dy = this.gridPos.y - trip.startPos.y;
        const dz = this.gridPos.z - trip.startPos.z;
        const ratio = Math.min(1, Math.hypot(dx, dy, dz) / trip.pathDist);
        if (trip.actionType === 'WANDER') {
            this._wanderTripCount = (this._wanderTripCount || 0) + 1;
            this._wanderStraightnessSum = (this._wanderStraightnessSum || 0) + ratio;
            if (trip.steps >= 3 && !this._nearEnemy && this._isCasualWander('WANDER')) {
                this.learn && this.learn({ type: 'EXPLORE_SUCCESS' });
            }
        } else if (trip.actionType && trip.actionType !== 'NONE') {
            this._purposefulTripCount = (this._purposefulTripCount || 0) + 1;
            this._purposefulStraightnessSum = (this._purposefulStraightnessSum || 0) + ratio;
        }
    }

    // M2 (Uncertainty Hesitation & Bounded Re-Planning):
    // Extends the existing capped retry + jittered micro-pause to capped exponential
    // backoff modulated by situational uncertainty (curiosity + low safety), while
    // damping hesitation and enforcing a strict cumulative pause budget (< 80% of
    // movingReplanStallMs) so moving-stall detection never fires mid-backoff and
    // starving golems never wait longer in food jams.
    // Anti-thrash constants (Hardcode Policy):
    //   MIN_PAUSE = 0.06s (prevents zero-duration tight retry spin)
    //   EMERGENCY_PAUSE_CEIL = 0.35s (keeps starving/exhausted retries brisk)
    //   CUMULATIVE_BUDGET_RATIO = 0.80 of movingReplanStallMs (~2.0s at 2500ms default)
    //   REPLAN_ON_RETRY = 3 (single bounded detour attempt after 2 backoff pauses clear transient passes)
    //   RETRY_CAP_FOOD = 10, RETRY_CAP_DEFAULT = 5, RETRY_CAP_STEP = 4
    _computeUncertaintyBackoffPause(retryCount, baseSec = 0.12, ignoreDynamicOccupancy = false) {
        const rawScale = (typeof window !== 'undefined' && window.hesitationScale !== undefined)
            ? Number(window.hesitationScale) : 1.0;
        const hesitationScale = Number.isFinite(rawScale) ? Math.max(0, rawScale) : 1.0;
        const rawMax = (typeof window !== 'undefined' && window.replanBackoffMax !== undefined)
            ? Number(window.replanBackoffMax) : 0.75;
        const backoffMax = Number.isFinite(rawMax) ? Math.max(0.15, Math.min(1.2, rawMax)) : 0.75;

        const curiosity = Math.max(0, Math.min(2, Number(this.personality?.curiosity ?? 0.6)));
        const safetyNorm = Math.max(0, Math.min(1, Number(this.needs?.safety ?? 100) / 100));
        const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined)
            ? Number(window.hungerEmergencyThreshold) : 10;
        const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined)
            ? Number(window.energyEmergencyThreshold) : 32;
        const inEmergency = (Number(this.needs?.hunger ?? 100) <= hungerEmergency)
            || (Number(this.needs?.energy ?? 100) <= energyEmergency);

        // Uncertainty factor: [0.80..1.48] normal (curiosity in [0..2], safety in [0..1]),
        // damped x0.60 ([0.48..0.89]) during hunger/energy emergency.
        const uncertaintyMul = (0.80 + (curiosity * 0.18) + ((1 - safetyNorm) * 0.32))
            * (inEmergency ? 0.60 : 1.0);
        // Capped exponential backoff: cap exponent at 2 and ceiling at 0.35s in food/emergency mode.
        const maxExp = (inEmergency || ignoreDynamicOccupancy) ? 2 : 3;
        const stepCeil = (inEmergency || ignoreDynamicOccupancy) ? Math.min(backoffMax, 0.35) : backoffMax;
        const expFactor = Math.pow(2, Math.max(0, Math.min(maxExp, (retryCount || 1) - 1)));
        const jitter = 0.85 + Math.random() * 0.30;
        const raw = baseSec * expFactor * uncertaintyMul * hesitationScale * jitter;
        return Math.max(0.06, Math.min(stepCeil, raw));
    }

    _getBlockedPauseBudgetSec() {
        const stallMs = (typeof window !== 'undefined' && Number.isFinite(Number(window.movingReplanStallMs)))
            ? Math.max(500, Number(window.movingReplanStallMs))
            : 2500;
        return (stallMs / 1000) * 0.80; // 2.0s at default 2500ms stall threshold
    }

    // M5 (Wandering vs. Purposeful Gait):
    // Distinguishes casual idle strolling from purposeful actions (including
    // emergency food-search WANDERs and active district migrations) in waypoint
    // meandering, glance-pauses, arrival delay, and visual walk cadence — while
    // strictly preserving the existing vertical climb/drop hop easing and pose overlays.
    _isCasualWander(actionType = this.action?.type) {
        if (actionType !== 'WANDER') return false;
        if (this._lastDistrictChoice && (Date.now() - this._lastDistrictChoice.at) < 6000) return false;
        const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined)
            ? Number(window.hungerEmergencyThreshold) : 10;
        const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined)
            ? Number(window.energyEmergencyThreshold) : 32;
        if ((this.needs?.hunger ?? 100) <= hungerEmergency || (this.needs?.energy ?? 100) <= energyEmergency) return false;
        return true;
    }

    _isPurposefulAction(actionType = this.action?.type) {
        return !!actionType && !this._isCasualWander(actionType);
    }

    _getWanderPauseChance() {
        const raw = (typeof window !== 'undefined' && window.wanderPauseChance !== undefined)
            ? Number(window.wanderPauseChance) : 0.18;
        return Number.isFinite(raw) ? Math.max(0, Math.min(0.6, raw)) : 0.18;
    }

    // M5: O(1) curious glance target for idle WANDER pauses, reusing the shared
    // per-tick spatialBuckets index (headless-safe, zero new spatial structures).
    _pickWanderLookTarget() {
        if (!this.gridPos) return null;
        const runtime = Character.getLiveCharacterRuntime();
        const sx = Math.floor(this.gridPos.x / 4);
        const sz = Math.floor(this.gridPos.z / 4);
        const sy = Math.floor(this.gridPos.y / 2);
        let nearest = null;
        let bestDist = 6;
        for (let bx = sx - 1; bx <= sx + 1; bx++) {
            for (let bz = sz - 1; bz <= sz + 1; bz++) {
                const bucket = runtime.spatialBuckets?.get(`${bx},${sy},${bz}`);
                if (!bucket) continue;
                for (const c of bucket) {
                    if (!c || c.id === this.id || !c.gridPos) continue;
                    const dist = Math.abs(this.gridPos.x - c.gridPos.x) + Math.abs(this.gridPos.z - c.gridPos.z);
                    if (dist > 0 && dist < bestDist) {
                        bestDist = dist;
                        nearest = c.gridPos;
                    }
                }
            }
        }
        if (nearest) return { x: nearest.x, y: nearest.y, z: nearest.z };
        const angle = Math.random() * Math.PI * 2;
        return {
            x: this.gridPos.x + Math.cos(angle) * 2.2,
            y: this.gridPos.y,
            z: this.gridPos.z + Math.sin(angle) * 2.2
        };
    }

    // M5: Insert at most 1 gentle flat side-step tile into casual WANDER paths
    // (0 extra bfsPath calls, validated via validatePath — inserted tile at
    // floor((len-1)/2) falls inside default pathValidateLookahead=8 for 2–4 tile
    // WANDER paths; skipped on vertical climb/drop segments so hop & gravity feel stay untouched).
    // Hardcode Policy: meander probability is min(0.75, 0.42 + 0.22*curiosity)
    // (~0.55 at default curiosity 0.6), capped to +1 tile so strolls never loop.
    _applyWanderMeander(path) {
        if (!Array.isArray(path) || path.length < 2 || !this.gridPos) return path;
        if (!this._isCasualWander()) return path;

        const curiosity = Math.max(0.2, Math.min(1.5, Number(this.personality?.curiosity ?? 0.6)));
        if (Math.random() > Math.min(0.75, 0.42 + curiosity * 0.22)) return path;

        const idx = Math.floor((path.length - 1) / 2);
        const prev = idx === 0 ? this.gridPos : path[idx - 1];
        const cur = path[idx];
        // Never bend across a vertical step (preserves climb/drop hop feel intact).
        if (!prev || !cur || prev.y !== cur.y) return path;
        const dx = cur.x - prev.x;
        const dz = cur.z - prev.z;
        if (Math.abs(dx) > 1 || Math.abs(dz) > 1 || (dx === 0 && dz === 0)) return path;

        const offsets = (dx !== 0 && dz !== 0)
            ? [{ x: prev.x + dx, y: prev.y, z: prev.z }, { x: prev.x, y: prev.y, z: prev.z + dz }]
            : [{ x: prev.x - dz, y: prev.y, z: prev.z + dx }, { x: prev.x + dz, y: prev.y, z: prev.z - dx }];
        const ordered = Math.random() < 0.5 ? offsets : [offsets[1], offsets[0]];

        for (const mid of ordered) {
            // Avoid duplicating any existing tile on the path (prevents backtrack loops).
            const alreadyOnPath = (mid.x === this.gridPos.x && mid.y === this.gridPos.y && mid.z === this.gridPos.z)
                || path.some(p => p.x === mid.x && p.y === mid.y && p.z === mid.z);
            if (alreadyOnPath) continue;
            const candidatePath = [...path.slice(0, idx), mid, ...path.slice(idx)];
            if (this.validatePath(candidatePath, { ignoreOccupied: false })) {
                return candidatePath;
            }
        }
        return path;
    }

    // M2 bounded detour re-plan: attempted at most once per congestion episode
    // (retry === 3, after 2 backoff pauses let transient traffic pass) and only
    // accepted when the detour takes a genuinely different first step from the blocked tile.
    _tryBoundedBlockReplan(ignoreDynamicOccupancy, blockedPos = null) {
        if (this._replanAttemptedThisBlock || !this.targetPos || !this.gridPos) return false;
        this._replanAttemptedThisBlock = true;
        const detour = this.bfsPath(this.gridPos, this.targetPos, 128, true, true, 3, ignoreDynamicOccupancy);
        if (!detour || detour.length === 0) return false;
        if (blockedPos && detour[0].x === blockedPos.x && detour[0].y === blockedPos.y && detour[0].z === blockedPos.z) {
            return false;
        }
        if (this.validatePath(detour, { ignoreOccupied: ignoreDynamicOccupancy })) {
            this.path = detour;
            this._totalReplans = (this._totalReplans || 0) + 1;
            this._beginMovementTripTelemetry();
            return true;
        }
        return false;
    }

    updateMovement(deltaTime) {
        // this.log('updateMovement', { targetPos: this.targetPos, gridPos: this.gridPos }); // コメントアウト
        if (!this.targetPos) { this.state = 'idle'; return; }
        if (!this._blockedRetryCount) this._blockedRetryCount = 0;
        const ignoreDynamicOccupancy = this.shouldIgnoreDynamicOccupancy();
        // --- small "alive" movement tweaks ---
        // variable speed (updated intermittently), micro-pauses (hesitation), and short arrival delay
        if (!this._speedTicker) {
            this._speedTicker = 0;
            this._nextSpeedChange = 0.8 + Math.random() * 1.7;
            this._speedMultiplier = 1.0;
        }
        this._speedTicker += deltaTime;
        if (this._speedTicker > this._nextSpeedChange) {
            this._speedMultiplier = 0.92 + Math.random() * 0.16; // between ~0.92 and ~1.08
            this._speedTicker = 0;
            this._nextSpeedChange = 0.8 + Math.random() * 2.0;
        }

        // arrival delay processing: if waiting to perform action after arriving
        if (this._arrivalDelay && this._arrivalDelay > 0) {
            this._arrivalDelay -= deltaTime;
            if (this._arrivalDelay <= 0) {
                this._arrivalDelay = 0;
                this.executeAction && this.executeAction();
            }
            return; // pause movement while thinking/performing arrival delay
        }

        // micro-pause timer decrement (hesitation while moving)
        if (this._microPauseTimer && this._microPauseTimer > 0) {
            this._microPauseTimer -= deltaTime;
            if (this._microPauseTimer > 0) return;
            this._microPauseTimer = 0;
        }
        // --- BFS経路探索（新システム使用） ---
        if (!this.path || this.path.length === 0 || !this.lastTargetPos ||
            this.lastTargetPos.x !== this.targetPos.x || this.lastTargetPos.y !== this.targetPos.y || this.lastTargetPos.z !== this.targetPos.z) {

            // 新しい統一された経路探索システムを使用
            this.path = this.findPathTo(this.targetPos, {
                maxSteps: 128,
                allowDiagonal: true,
                allowVertical: true,
                directMoveThreshold: 3,
                ignoreOccupied: ignoreDynamicOccupancy
            });

            // stamp the world state when we computed this path to avoid needless recompute
            try { if (typeof window !== 'undefined') { this._pathWorldStamp = window.worldChangeCounter || 0; } } catch (e) { this._pathWorldStamp = undefined; }

            this.lastTargetPos = { ...this.targetPos };
            // Validate path immediately after computation to avoid outdated/blocked routes
            if (!this.path || this.path.length === 0 || !this.validatePath(this.path, { ignoreOccupied: ignoreDynamicOccupancy })) {
                // try fallback to bfsPath (older but sometimes more permissive)
                if (this._bfsRetryUntil && Date.now() < this._bfsRetryUntil) {
                    this.log('Delaying BFS fallback due to recent failures', {until: this._bfsRetryUntil});
                    this.path = null;
                } else {
                    this.path = this.bfsPath(this.gridPos, this.targetPos, 128, true, true, 3, ignoreDynamicOccupancy);
                }
            }

            // If we obtained a valid path, reset invalidation counter
            if (this.path && this.path.length > 0 && this.validatePath(this.path, { ignoreOccupied: ignoreDynamicOccupancy })) {
                this._pathInvalidationCount = 0;
                this._wanderGlancePausedThisTrip = false; // reset per path acquisition
                if (this._isCasualWander()) {
                    this.path = this._applyWanderMeander(this.path);
                }
                this._beginMovementTripTelemetry();
            }

            if (!this.path || this.path.length === 0 || !this.validatePath(this.path, { ignoreOccupied: ignoreDynamicOccupancy })) {
                // --- CHOP_WOOD特化: 木材収集失敗時の積極的対処 ---
                if (this.action && this.action.type === 'CHOP_WOOD') {
                    this.log('CHOP_WOOD pathfinding failed, trying alternative approach');

                    // 近くの木材を再検索（範囲を拡大）
                    const alternativeWood = this.findClosestWood();
                    if (alternativeWood && alternativeWood !== this.action.target) {
                        this.log('Found alternative wood target, switching');
                        this.action.target = alternativeWood;
                        this.setNavigationTarget(alternativeWood);
                        this.path = this.bfsPath(this.gridPos, this.targetPos);
                        if (this.path && this.path.length > 0) {
                            this.bfsFailCount = 0;
                            return; // 成功した場合は続行
                        }
                    }

                    // それでも失敗した場合、近距離なら強制実行
                    const currentTarget = this.action.target || alternativeWood;
                    if (currentTarget) {
                        const dist = Math.abs(this.gridPos.x - currentTarget.x) +
                                    Math.abs(this.gridPos.y - currentTarget.y) +
                                    Math.abs(this.gridPos.z - currentTarget.z);
                        if (dist <= 3) { // 3ブロック以内なら強制実行
                            this.log('CHOP_WOOD: Force execution within 3 blocks, distance:', dist);
                            this.state = 'working';
                            this.clearNavigationState();
                            this.executeAction();
                            return;
                        }
                    }
                }

                if (ignoreDynamicOccupancy && this.tryRetargetFoodApproach && this.tryRetargetFoodApproach()) {
                    this.bfsFailCount = 0;
                    return;
                }
                // --- COLLECT_FOOD failure should only affect this character briefly ---
                if (this.action && this.action.type === 'COLLECT_FOOD' && this.action.target && (this.bfsFailCount || 0) >= 1) {
                    const {x, y, z} = this.action.target;
                    if (!this._failedFoodTargets) this._failedFoodTargets = new Map();
                    this._failedFoodTargets.set(`${x},${y},${z}`, Date.now());
                    const retrySeconds = Math.max(5, Number((typeof window !== 'undefined' && window.foodTargetRetrySeconds !== undefined) ? window.foodTargetRetrySeconds : 25));
                    this.log('Added unreachable food target to local retry memory after repeated path failures', {x, y, z, retrySeconds});
                }
                this.bfsFailCount = (this.bfsFailCount || 0) + 1;
                this.log('BFS failed, incrementing bfsFailCount', this.bfsFailCount);
                // set a small retry cooldown proportional to bfsFailCount to avoid tight loops
                try {
                    const baseMs = (typeof window !== 'undefined' && window.bfsRetryBaseMs !== undefined) ? Number(window.bfsRetryBaseMs) : 300;
                    const perFailMs = (typeof window !== 'undefined' && window.bfsRetryBackoffMs !== undefined) ? Number(window.bfsRetryBackoffMs) : 200;
                    const extra = Math.min(2000, (this.bfsFailCount || 0) * perFailMs);
                    // add some jitter so many characters don't retry in sync
                    const jitter = Math.floor(Math.random() * Math.min(400, Math.max(100, perFailMs)));
                    this._bfsRetryUntil = Date.now() + baseMs + extra + jitter;
                } catch (e) {}
                // --- 経路が見つからないとき: 近くの壊せるブロックを壊して道を作る ---
                let brokeBlock = false;
                const directions = [
                    {dx:1, dy:0, dz:0}, {dx:-1, dy:0, dz:0}, {dx:0, dy:0, dz:1}, {dx:0, dy:0, dz:-1},
                    {dx:0, dy:1, dz:0}, {dx:0, dy:-1, dz:0}
                ];
                for (const dir of directions) {
                    const x = this.gridPos.x + dir.dx;
                    const y = this.gridPos.y + dir.dy;
                    const z = this.gridPos.z + dir.dz;
                    const key = `${x},${y},${z}`;
                    const blockId = worldData.get(key);
                    const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
                    // 掘る前に落下先が安全か判定
                    if (blockType && blockType.diggable) {
                        // Avoid repeatedly digging the same block: keep a recent-dig map with TTL
                        try {
                            if (typeof window !== 'undefined') {
                                if (!window._recentlyDug) window._recentlyDug = new Map();
                            }
                            const digKey = `${x},${y},${z}`;
                            // If another char recently failed to dig this reserved block, skip it briefly
                            const failMap = (typeof window !== 'undefined') ? window._digBlockFailCounts : null;
                            const failT = failMap ? failMap.get(digKey) : null;
                            const failSkipMs = (typeof window !== 'undefined' && window.digFailSkipMs !== undefined) ? Number(window.digFailSkipMs) : 4000;
                            if (failT) {
                                // failT may be a past timestamp (last fail) or a future-until timestamp (backoff until)
                                const nowT = Date.now();
                                if (failT > nowT) {
                                    // stored as future-until timestamp -> skip until then
                                    // add a small cooldown to avoid immediate retry loops
                                    this.actionCooldown = Math.max(this.actionCooldown || 0, 0.6 + Math.random() * 0.6);
                                    try { this._scheduleShortBfsRetry(); } catch(e){}
                                    continue;
                                }
                                if ((nowT - failT) < failSkipMs) {
                                    // recent failure within TTL
                                    // add a small cooldown to avoid immediate retry loops
                                    this.actionCooldown = Math.max(this.actionCooldown || 0, 0.6 + Math.random() * 0.6);
                                    try { this._scheduleShortBfsRetry(); } catch(e){}
                                    continue;
                                }
                            }
                            const now = Date.now();
                            const recentMs = (typeof window !== 'undefined' && window.recentDigCooldownMs !== undefined) ? window.recentDigCooldownMs : 10000;
                            const lastAttempt = (typeof window !== 'undefined' && window._recentlyDug) ? window._recentlyDug.get(digKey) : null;
                            // allow override of recent-dig throttle when we've repeatedly failed to find a path
                            // but require a fraction of the cooldown to have passed so override isn't too aggressive
                            const allowOverrideAfterFails = (typeof window !== 'undefined' && window.recentDigAllowAfterBfsFailCount !== undefined) ? Number(window.recentDigAllowAfterBfsFailCount) : 1;
                            const overrideMinFraction = (typeof window !== 'undefined' && window.digOverrideMinFraction !== undefined) ? Number(window.digOverrideMinFraction) : 0.6;
                            const shouldOverride = (this.bfsFailCount && this.bfsFailCount > allowOverrideAfterFails && (!lastAttempt || (now - lastAttempt) > (recentMs * overrideMinFraction)));
                            if (lastAttempt && (now - lastAttempt) < recentMs && !shouldOverride) {
                                this.log('Skip digging: recently attempted', digKey);
                                // small cooldown so this char doesn't immediately retry and cause visual jitter
                                this.actionCooldown = Math.max(this.actionCooldown || 0, 0.6 + Math.random() * 0.6);
                                try { this._bfsRetryUntil = Date.now() + 150 + Math.floor(Math.random() * 250); } catch(e){}
                                continue;
                            }
                                if (lastAttempt && (now - lastAttempt) < recentMs && shouldOverride) {
                                // When overriding, add a small randomized backoff so multiple chars do not all retry simultaneously
                                const extraBackoff = 200 + Math.floor(Math.random() * 800); // 200-1000ms
                                const failMap2 = (typeof window !== 'undefined') ? window._digBlockFailCounts : null;
                                try {
                                    if (failMap2) failMap2.set(digKey, Date.now() + extraBackoff);
                                } catch (e) {}
                                this.log('Override recent-dig throttle due to repeated BFS failures (with backoff)', digKey, {bfsFailCount: this.bfsFailCount, backoffMs: extraBackoff});
                                }
                        } catch (e) { /* ignore */ }

                        let fallY = y;
                        // 掘ったら落下する場合は下まで落ちる
                        while (fallY > 0 && !worldData.has(`${x},${fallY-1},${z}`)) fallY--;
                        if (this.isSafeToFallOrDig(x, fallY, z)) {
                            this._digAnimTimer = 0.5;
                            this._digAnimTarget = { x, y, z };
                            // use reservation-based removal and only treat as success if it actually removed
                            const removed = this.reserveAndRemoveBlock(x, y, z, { allowBottomRescue: true });
                            if (removed) {
                                // record recent dig attempt to avoid repetition
                                try {
                                    if (typeof window !== 'undefined' && window._recentlyDug) {
                                        window._recentlyDug.set(`${x},${y},${z}`, Date.now());
                                    }
                                } catch (e) {}
                                this.log('Rescue: destroyed nearby diggable block to create path (safe)', {x, y, z, fallY});
                                brokeBlock = true;
                                // Give more time after rescue digging so other chars/world update
                                const digCooldown = (typeof window !== 'undefined' && window.digActionCooldown !== undefined) ? window.digActionCooldown : 2200;
                                this.actionCooldown = (digCooldown / 1000) + Math.random() * 0.5;
                                break;
                            } else {
                                this.log('Rescue attempt did not remove block (reserved/protected), continuing', {x, y, z, fallY});
                            }
                        } else {
                            this.log('Skip digging: fall destination not safe', {x, y, z, fallY});
                        }
                    }
                }
                // --- 一定回数失敗したら: ランダムな方向に強制掘削（安全な落下先のみ） ---
                if (!brokeBlock && this.bfsFailCount > 2) {
                    const digDirs = directions.filter(d => {
                        const x = this.gridPos.x + d.dx;
                        const y = this.gridPos.y + d.dy;
                        const z = this.gridPos.z + d.dz;
                        const key = `${x},${y},${z}`;
                        const blockId = worldData.get(key);
                        // 強制掘削も安全な落下先のみ許可
                        const normBlockId = this._normalizeBlockVal(blockId);
                        if (normBlockId !== undefined && normBlockId !== null && normBlockId !== BLOCK_TYPES.AIR.id) {
                            let fallY = y;
                            while (fallY > 0 && !worldData.has(`${x},${fallY-1},${z}`)) fallY--;
                            return this.isSafeToFallOrDig(x, fallY, z);
                        }
                        return false;
                    });
                    if (digDirs.length > 0) {
                        const randDir = digDirs[Math.floor(Math.random() * digDirs.length)];
                        const x = this.gridPos.x + randDir.dx;
                        const y = this.gridPos.y + randDir.dy;
                        const z = this.gridPos.z + randDir.dz;
                        this._digAnimTimer = 0.5;
                        this._digAnimTarget = { x, y, z };
                        // use reservation-based removal and only treat as success if actually removed
                        const removed = this.reserveAndRemoveBlock(x, y, z, { allowBottomRescue: true });
                        if (removed) {
                            this.log('Rescue: forcibly dug random direction after multiple path fails', {x, y, z});
                            this.bfsFailCount = 0; // リセット
                            this.actionCooldown = 2.0; // Give time for the change to take effect
                            this.state = 'idle';
                            return;
                        } else {
                            this.log('Forced-dig attempt did not remove block (reserved/protected), skipping', {x, y, z});
                        }
                    }
                }
                if (this.bfsFailCount > 2) {
                    const tpos = this.action?.target;
                    this.log(`BFS: too many failures, giving up [action=${this.action?.type} target=${tpos ? `${tpos.x},${tpos.y},${tpos.z}` : 'none'}]`);

                        this.clearNavigationState();
                    this.state = 'idle';
                    this.bfsFailCount = 0;
                    this.actionCooldown = 2.0; // Longer cooldown when giving up
                    // Release reservation for this target if we reserved it and increment failure count
                    if (this.action && this.action.target) {
                        const tx = this.action.target.x, ty = this.action.target.y, tz = this.action.target.z;
                        const tkey = `${tx},${ty},${tz}`;
                        Character.releaseReservation(tkey, this.id);
                        const res = Character.incrFailedTarget(tkey);
                        if (res === -1) {
                            this.log('Target reached blacklist threshold, blacklisting until TTL:', tkey);
                        }
                    }
                    // release any sidestep reservation held by this character
                    this.releaseReservedSidestep && this.releaseReservedSidestep();
                    return;
                }
                this.log(`BFS: path failed, retrying [action=${this.action?.type} fail#${this.bfsFailCount}]`);

                this.actionCooldown = brokeBlock ? 2.0 : 1.0; // Longer cooldown if we dug a block
                this.state = 'idle';
                return;
            }
            this.bfsFailCount = 0;
        }
        // 1マスずつ進む
        const next = this.path[0];
            if (!next) {
            // An exhausted partial path is a failure, not arrival at the target.
            if (this.gridPos.x !== this.targetPos.x || this.gridPos.y !== this.targetPos.y || this.gridPos.z !== this.targetPos.z) {
                this.bfsFailCount = (this.bfsFailCount || 0) + 1;
                if (this.bfsFailCount > 2) {
                    const tpos = this.action?.target;
                    this.log(`BFS: too many failures, giving up [action=${this.action?.type} target=${tpos ? `${tpos.x},${tpos.y},${tpos.z}` : 'none'}]`);
                    this.clearNavigationState();
                    this.state = 'idle';
                    this.bfsFailCount = 0;
                    this.actionCooldown = 2.0;
                    if (this.action && this.action.target) {
                        const { x, y, z } = this.action.target;
                        const tkey = `${x},${y},${z}`;
                        Character.releaseReservation(tkey, this.id);
                        const res = Character.incrFailedTarget(tkey);
                        if (res === -1) {
                            this.log('Target reached blacklist threshold, blacklisting until TTL:', tkey);
                        }
                    }
                    this.releaseReservedSidestep && this.releaseReservedSidestep();
                    return;
                }
                this.log(`BFS: path failed, retrying [action=${this.action?.type} fail#${this.bfsFailCount}]`);
                this.actionCooldown = 1.0;
                this.state = 'idle';
                return;
            }
            // clear any sidestep reservation when path emptied
            this.releaseReservedSidestep && this.releaseReservedSidestep();
            this.state = 'idle';
            this.clearNavigationState();
            this.log(`Arrived [action=${this.action?.type} pos=${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}]`);
            this.performAction && this.performAction();
            return;
        }
        // If the next cell is occupied by another character, try a local avoidance sidestep
        if (this.isOccupiedByOther(next.x, next.y, next.z)) {
            const sidestep = this.tryLocalAvoidance(next);
            if (sidestep) {
                // Prepend sidestep to path so we move there first
                this.path.unshift(sidestep);
                this._blockedRetryCount = 0;
            } else {
                // Temporary congestion: capped exponential backoff + single bounded re-plan (M2).
                this._blockedRetryCount += 1;
                this._totalBlockedRetries = (this._totalBlockedRetries || 0) + 1;
                const blockedRetryLimit = ignoreDynamicOccupancy ? 10 : 5;
                if (this._blockedRetryCount === 3 && this._tryBoundedBlockReplan(ignoreDynamicOccupancy, next)) {
                    const p = this._computeUncertaintyBackoffPause(1, 0.10, ignoreDynamicOccupancy);
                    this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + p;
                    this._microPauseTimer = Math.max(this._microPauseTimer || 0, p);
                    return;
                }
                const pauseSec = this._computeUncertaintyBackoffPause(this._blockedRetryCount, 0.12, ignoreDynamicOccupancy);
                this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + pauseSec;
                this._microPauseTimer = Math.max(this._microPauseTimer || 0, pauseSec);
                if (this._blockedRetryCount < blockedRetryLimit && this._blockedPauseAccumSec < this._getBlockedPauseBudgetSec()) {
                    return;
                }
                // Prolonged block: try an alternate food approach before giving up.
                if (ignoreDynamicOccupancy && this.tryRetargetFoodApproach && this.tryRetargetFoodApproach()) {
                    this._totalReplans = (this._totalReplans || 0) + 1;
                    this._blockedPauseAccumSec = 0;
                    this._replanAttemptedThisBlock = false;
                    return;
                }
                this.releaseReservedSidestep && this.releaseReservedSidestep();
                this.clearNavigationState({ clearTarget: false, resetBlockedRetry: true });
                this.state = 'idle';
                this.actionCooldown = 0.6 + Math.random() * 0.3;
                return;
            }
        }
        // Re-validate remaining path in case world changed while moving
        // Check if world changed since we computed the path; if not, proceed to validate.
        const currentWorldStamp = (typeof window !== 'undefined') ? (window.worldChangeCounter || 0) : 0;
        if (this._pathWorldStamp !== undefined && this._pathWorldStamp === currentWorldStamp) {
            if (!this.validatePath(this.path, { ignoreOccupied: ignoreDynamicOccupancy })) {
                this.log('Path invalidated mid-move, clearing and will recompute');
                this._totalReplans = (this._totalReplans || 0) + 1;
                this.releaseReservedSidestep && this.releaseReservedSidestep();
                this.clearNavigationState({ clearTarget: false });
            } else {
                // path still valid under same world stamp
            }
        } else {
            // world changed since path was computed -> be conservative: revalidate fully
            if (!this.validatePath(this.path, { ignoreOccupied: ignoreDynamicOccupancy })) {
                this.log('World changed since path computed; path invalid, clearing');
                this._totalReplans = (this._totalReplans || 0) + 1;
                this.releaseReservedSidestep && this.releaseReservedSidestep();
                this.clearNavigationState({ clearTarget: false });
            }
        }
        if (!this.path || this.path.length === 0) {
            this.state = 'idle';
            // path invalidation backoff: avoid immediate recompute loops (tunable)
            if (!this._pathInvalidationCount) this._pathInvalidationCount = 0;
            this._pathInvalidationCount++;
            const factor = 0.2;
            const maxExtra = 2.0;
            const extra = Math.min(maxExtra, factor * this._pathInvalidationCount);
            this.actionCooldown = 0.4 + extra + Math.random() * 0.2;
            // if we've had many invalidations recently, reset counters and add longer cooldown
            if (this._pathInvalidationCount > 6) {
                this._pathInvalidationCount = 0;
                this.actionCooldown += 0.8 + Math.random() * 0.8;
            }
            return;
        }
        // --- 落下先が安全か判定してから移動 ---
        if (next.y < this.gridPos.y) {
            // 下に降りる場合、落下先が安全か判定
            if (!this.isSafeToFallOrDig(next.x, next.y, next.z)) {
                this.log('Skip move: fall destination not safe', {from: this.gridPos, to: next});
                this.state = 'idle';
                this.clearNavigationState({ clearTarget: false });
                this.actionCooldown = 0.5;
                return;
            }
        }
        const prevGridPos = { ...this.gridPos };
        const targetWorldPos = gridToWorldPosition(next);
        const direction = targetWorldPos.clone().sub(this.mesh.position);
        // 顔の向き（body/headのrotation.y）を移動方向に合わせる
        if (direction.lengthSq() > 0.0001) {
            const desired = Math.atan2(direction.x, direction.z);
            if (this._bodyYaw === undefined) this._bodyYaw = this.body.rotation.y || 0;
            let delta = desired - this._bodyYaw;
            while (delta > Math.PI) delta -= Math.PI * 2;
            while (delta < -Math.PI) delta += Math.PI * 2;
            const maxTurnRate = (typeof window !== 'undefined' && window.characterTurnRateRad !== undefined) ? Number(window.characterTurnRateRad) : 8.0;
            const maxTurn = Math.max(0.05, maxTurnRate * deltaTime);
            const turn = Math.max(-maxTurn, Math.min(maxTurn, delta));
            this._bodyYaw += turn;
            // Normalize _bodyYaw to [-π, π] to prevent float accumulation over time
            while (this._bodyYaw > Math.PI)  this._bodyYaw -= Math.PI * 2;
            while (this._bodyYaw < -Math.PI) this._bodyYaw += Math.PI * 2;
            // Rotate the ROOT mesh so ALL parts (arms, legs, voxels) face the direction.
            // voxelcharcreator.html does the same: group.rotation.y = facing angle.
            this.mesh.rotation.y = this._bodyYaw;
            // Normalize delta so head always takes the short way around (no vertical loops)
            // Skip head turn from movement when lookTarget is active — look-at takes priority
            if (!this._lookTargetPos) {
                // head.rotation.y is now mesh-LOCAL space → converge toward 0 (straight ahead)
                let _hDelta = -this.head.rotation.y;
                while (_hDelta > Math.PI)  _hDelta -= Math.PI * 2;
                while (_hDelta < -Math.PI) _hDelta += Math.PI * 2;
                this.head.rotation.y += _hDelta * 0.35;
            }
        }
    // apply speed multiplier for slight variation
    const aging = this.getAgingProfile ? this.getAgingProfile() : { mobilityMul: 1.0 };
    const pregnancyMovementSpeedMultiplier = (typeof window !== 'undefined' && window.pregnancyMovementSpeedMultiplier !== undefined) ? Number(window.pregnancyMovementSpeedMultiplier) : 0.75;
    const effectiveSpeed = (this.movementSpeed || 1.0) * (this._speedMultiplier || 1.0) * (aging.mobilityMul || 1.0) * (this._pregnant ? pregnancyMovementSpeedMultiplier : 1.0);
    this._lastEffectiveSpeed = effectiveSpeed;
    const moveDistance = effectiveSpeed * deltaTime;
        if (direction.length() < moveDistance) {
            // 移動実行前の最終当たり判定チェック
            const moveCheck = this.canMoveToPosition(next.x, next.y, next.z);
            if (!moveCheck.canMove) {
                this.log(`Movement blocked: ${moveCheck.reason} at target position:`, next);
                // Transient block: capped exponential backoff + single bounded re-plan (M2).
                this._blockedRetryCount += 1;
                this._totalBlockedRetries = (this._totalBlockedRetries || 0) + 1;
                if (this._blockedRetryCount === 3 && this._tryBoundedBlockReplan(ignoreDynamicOccupancy, next)) {
                    const p = this._computeUncertaintyBackoffPause(1, 0.10, ignoreDynamicOccupancy);
                    this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + p;
                    this._microPauseTimer = Math.max(this._microPauseTimer || 0, p);
                    return;
                }
                const pauseSec = this._computeUncertaintyBackoffPause(this._blockedRetryCount, 0.10, ignoreDynamicOccupancy);
                this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + pauseSec;
                this._microPauseTimer = Math.max(this._microPauseTimer || 0, pauseSec);
                if (this._blockedRetryCount >= 4 || this._blockedPauseAccumSec >= this._getBlockedPauseBudgetSec()) {
                    if (ignoreDynamicOccupancy && this.tryRetargetFoodApproach && this.tryRetargetFoodApproach()) {
                        this._totalReplans = (this._totalReplans || 0) + 1;
                        this._blockedPauseAccumSec = 0;
                        this._replanAttemptedThisBlock = false;
                        return;
                    }
                    this.clearNavigationState({ clearTarget: false, resetBlockedRetry: true });
                    this.state = 'idle';
                    this.actionCooldown = 0.5 + Math.random() * 0.3;
                }
                return;
            }

                this.mesh.position.copy(targetWorldPos);
            this.gridPos = {x: next.x, y: next.y, z: next.z};
            this._lastMoveProgressTime = Date.now();
            this._blockedRetryCount = 0;
            this._blockedPauseAccumSec = 0;
            this._replanAttemptedThisBlock = false;
            // --- ここで移動距離を加算 ---
            const dist = Math.abs(prevGridPos.x - next.x) + Math.abs(prevGridPos.y - next.y) + Math.abs(prevGridPos.z - next.z);
            if (dist > 0) {
                this.moveDistance += dist;
                if (this._activeTrip) {
                    this._activeTrip.steps += 1;
                    this._activeTrip.pathDist += Math.hypot(next.x - prevGridPos.x, next.y - prevGridPos.y, next.z - prevGridPos.z);
                }
            }
            this.path.shift();
            // If we moved into a reserved sidestep position we held, clear that reservation now
            if (this._reservedSidestepKey) {
                const arrivedKey = `${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`;
                if (arrivedKey === this._reservedSidestepKey) {
                    this.releaseReservedSidestep && this.releaseReservedSidestep();
                }
            }
            if (this.path.length === 0) {
                this._finishMovementTripTelemetry();
                // M5: Purposeful & emergency actions pause briskly (80-180ms); casual WANDER
                // lingers longer (180-420ms) with occasional curious look-at glances (< 0.70s cap).
                if (!this._isCasualWander()) {
                    this._arrivalDelay = 0.08 + Math.random() * 0.10;
                } else {
                    let wanderDelay = 0.18 + Math.random() * 0.24;
                    const pauseChance = this._getWanderPauseChance();
                    const curiosity = Math.max(0.2, Math.min(1.5, Number(this.personality?.curiosity ?? 0.6)));
                    if (pauseChance > 0 && Math.random() < pauseChance * (0.75 + 0.35 * curiosity)) {
                        wanderDelay = Math.min(0.70, wanderDelay + 0.20 + Math.random() * 0.22);
                        const glance = this._pickWanderLookTarget();
                        if (glance) {
                            this._lookTargetPos = glance;
                            this._lookHoldTimer = 0.55 + Math.random() * 0.55;
                        }
                    }
                    this._arrivalDelay = wanderDelay;
                }
                return;
            }
            // M5: Occasional single mid-stroll curious glance-pause during casual WANDER
            // (never during purposeful/emergency moves; capped <= 0.48s, max once per path acquisition).
            if (this._isCasualWander() && !this._wanderGlancePausedThisTrip && this.path.length >= 2) {
                const pauseChance = this._getWanderPauseChance();
                if (pauseChance > 0 && Math.random() < pauseChance * 0.50) {
                    this._wanderGlancePausedThisTrip = true;
                    this._microPauseTimer = Math.max(this._microPauseTimer || 0, 0.24 + Math.random() * 0.24);
                    const glance = this._pickWanderLookTarget();
                    if (glance) {
                        this._lookTargetPos = glance;
                        this._lookHoldTimer = 0.50 + Math.random() * 0.45;
                    }
                }
            }
        } else {
            direction.normalize();
            // Vertical steps (climbing up / descending down one block) used to move in a
            // straight 3D line blending X/Z and Y progress equally — reads as "floating"
            // diagonally through the block's corner rather than a climb/descent. Ease the
            // height component separately from horizontal progress instead: fast-rise
            // early when climbing (step up, then walk across the top), stay level then
            // drop late when descending (walk to the edge, then step off). Pathfinding/
            // validity is untouched — this only reshapes movement within an already-valid
            // segment, so it can't strand characters the way stricter footing rules could.
            const isVerticalStep = next.y !== this.gridPos.y;
            let nextWorldPos;
            if (isVerticalStep) {
                const dx = targetWorldPos.x - this.mesh.position.x;
                const dz = targetWorldPos.z - this.mesh.position.z;
                const horizDist = Math.hypot(dx, dz);
                const horizMoveDistance = Math.min(horizDist, moveDistance);
                let nextX = this.mesh.position.x, nextZ = this.mesh.position.z;
                if (horizDist > 0.0001) {
                    nextX += (dx / horizDist) * horizMoveDistance;
                    nextZ += (dz / horizDist) * horizMoveDistance;
                }
                // Progress approximated from remaining horizontal distance (adjacent grid
                // cells are ~1 unit apart; diagonal steps under-report early progress
                // slightly, an acceptable cosmetic approximation).
                const progress = Math.max(0, Math.min(1, 1 - horizDist));
                const climbing = next.y > this.gridPos.y;
                const easedProgress = climbing
                    ? 1 - Math.pow(1 - progress, 3)  // fast rise, then level off
                    : Math.pow(progress, 3);         // stay level, then drop
                const startY = gridToWorldPosition(this.gridPos).y;
                const nextY = startY + (targetWorldPos.y - startY) * easedProgress;
                // Clone an existing Vector3 rather than constructing one — THREE isn't
                // imported into this module directly.
                nextWorldPos = targetWorldPos.clone();
                nextWorldPos.set(nextX, nextY, nextZ);
            } else {
                nextWorldPos = this.mesh.position.clone().add(direction.clone().multiplyScalar(moveDistance));
            }
            const traverse = this.canTraverseWorldSegment(this.mesh.position, nextWorldPos);
            if (!traverse.canMove) {
                const slideTarget = this.tryWallSlideMove(direction, moveDistance);
                if (slideTarget) {
                    this.mesh.position.copy(slideTarget);
                    this._lastMoveProgressTime = Date.now();
                    this._blockedRetryCount = Math.max(0, (this._blockedRetryCount || 0) - 1);
                    return;
                }
                this._blockedRetryCount += 1;
                this._totalBlockedRetries = (this._totalBlockedRetries || 0) + 1;
                if (this._blockedRetryCount === 3 && this._tryBoundedBlockReplan(ignoreDynamicOccupancy, next)) {
                    const p = this._computeUncertaintyBackoffPause(1, 0.08, ignoreDynamicOccupancy);
                    this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + p;
                    this._microPauseTimer = Math.max(this._microPauseTimer || 0, p);
                    return;
                }
                const pauseSec = this._computeUncertaintyBackoffPause(this._blockedRetryCount, 0.08, ignoreDynamicOccupancy);
                this._blockedPauseAccumSec = (this._blockedPauseAccumSec || 0) + pauseSec;
                this._microPauseTimer = Math.max(this._microPauseTimer || 0, pauseSec);
                if (this._blockedRetryCount >= 4 || this._blockedPauseAccumSec >= this._getBlockedPauseBudgetSec()) {
                    this.log(`Movement segment blocked: ${traverse.reason}`, traverse.at || {});
                    this.clearNavigationState({ clearTarget: false, resetBlockedRetry: true });
                    this.state = 'idle';
                    this.actionCooldown = 0.45 + Math.random() * 0.25;
                }
                return;
            }
            this.mesh.position.copy(nextWorldPos);
        }
        // --- 汎用スタック判定＋救助（移動中も呼ぶ） ---
        const stuckInfo = this.isStuck();
        this.rescueStuck(stuckInfo, deltaTime);
        // --- 角スタック救済ロジック ---
        // 1. 角スタック検出: 周囲2方向が壁で進めない（L字型や角）
        // 2. 一定時間（例: 1.5秒）動けなければ強制的に1つ壊す
        if (!this._cornerStuckTimer) this._cornerStuckTimer = 0;
        let isCornerStuck = false;
        let wallCount = 0;
        let wallPos = null;
        const directions = [
            {dx:1, dz:0}, {dx:-1, dz:0}, {dx:0, dz:1}, {dx:0, dz:-1}
        ];
        for (const dir of directions) {
            const x = this.gridPos.x + dir.dx;
            const z = this.gridPos.z + dir.dz;
            const y = this.gridPos.y;
            const key = `${x},${y},${z}`;
            const blockId = worldData.get(key);
            const normBlockId2 = this._normalizeBlockVal(blockId);
            if (normBlockId2 && normBlockId2 !== BLOCK_TYPES.AIR.id) {
                wallCount++;
                if (!wallPos) wallPos = {x, y, z};
            }
        }
        // 2方向以上が壁なら角スタックの可能性
        if (wallCount >= 2) {
            // 進行方向が壁で進めない場合のみ
            if (this.state === 'moving' && direction.length() < 0.01) {
                isCornerStuck = true;
            }
        }
        if (isCornerStuck) {
            this._cornerStuckTimer += deltaTime;
            if (this._cornerStuckTimer > 1.5 && wallPos) {
                // 強制的に壁を壊して脱出
                this._digAnimTimer = 0.5;
                this._digAnimTarget = { x: wallPos.x, y: wallPos.y, z: wallPos.z };
                // use reservation-based removal for wall break
                const removed = this.reserveAndRemoveBlock(wallPos.x, wallPos.y, wallPos.z);
                if (removed) {
                    this.log('Break out: forcibly destroyed block to escape corner deadlock', wallPos);
                    this._cornerStuckTimer = 0;
                    // 経路再探索
                    this.path = this.bfsPath(this.gridPos, this.targetPos);
                } else {
                    this.log('Corner-break attempt failed (reserved/protected), will retry later', wallPos);
                }
            }
        } else {
            this._cornerStuckTimer = 0;
        }
    }

    // Try a very small local avoidance: look for adjacent free tile (same y) that's not occupied
    tryLocalAvoidance(target) {
    // prefer sidesteps perpendicular to direction to target; if target is higher, prefer upward step
    const dirX = Math.sign(target.x - this.gridPos.x);
    const dirZ = Math.sign(target.z - this.gridPos.z);
    const preferUp = target.y > this.gridPos.y;
    const lateral = [];
    if (dirX !== 0) lateral.push({dx:0,dy:0,dz:1}, {dx:0,dy:0,dz:-1});
    if (dirZ !== 0) lateral.push({dx:1,dy:0,dz:0}, {dx:-1,dy:0,dz:0});
    // fallback sequence
    const candidates = [...lateral, {dx: -dirX, dy:0, dz: -dirZ}, {dx: dirX, dy:0, dz: dirZ}];
    if (preferUp) candidates.unshift({dx:0,dy:1,dz:0});

    for (const c of candidates) {
            const nx = this.gridPos.x + c.dx;
            const ny = this.gridPos.y + c.dy;
            const nz = this.gridPos.z + c.dz;
            if (ny < 0 || ny > maxHeight) continue;
            const posKey = `${nx},${ny},${nz}`;
            if (worldData.has(posKey)) continue;
            if (this.isOccupiedByOther(nx, ny, nz)) continue;
            // ensure footing
            const below = `${nx},${ny-1},${nz}`;
            if (ny > 0 && !worldData.has(below)) continue;
            // attempt to reserve this sidestep to avoid races
            const sidestepKey = posKey;
            const reserved = Character.reserveTarget(sidestepKey, this.id, (typeof window !== 'undefined' && window.sidestepReserveMs) ? window.sidestepReserveMs : 2000);
            if (reserved) {
                // remember reserved sidestep to release later if needed
                this._reservedSidestepKey = sidestepKey;
                return { x: nx, y: ny, z: nz };
            }
        }
        return null;
    }

    getVisualPerfProfile() {
        // Frame-level cache: avoid computing twice per update (updateAnimations + updateThoughtBubble)
        const now = performance.now();
        if (this._perfProfileCache && (now - this._perfProfileCacheTs) < 14) {
            return this._perfProfileCache;
        }
        const selectedId = (typeof window !== 'undefined' && window.selectedCharacterId !== undefined && window.selectedCharacterId !== null)
            ? String(window.selectedCharacterId)
            : '';
        const isSelected = selectedId !== '' && String(this.id) === selectedId;
        const activeCount = (typeof window !== 'undefined' && Number.isFinite(window.__activeCharacterCount))
            ? Number(window.__activeCharacterCount)
            : Character.getLiveCharacterRuntime().alive.length;
        // animUrgent: requires full-rate animation — only visually salient events.
        // Deliberately excludes low needs: a resting/walking char with low energy looks
        // identical at 12fps vs 60fps, and including it caused whole-colony throttle bypass
        // during energy crises (all N chars urgent → O(N) full anim every frame).
        const animUrgent = isSelected || this.loveTimer > 0 || !!this._nearEnemy
            || !!(this._homeAbsorb && this._homeAbsorb.phase !== 'inside');
        // needsUrgent: used only for thought-bubble refresh rate — keeps needs visible to player.
        const needsUrgent = animUrgent
            || !!(this.needs && (this.needs.hunger < 35 || this.needs.energy < 30 || this.needs.safety < 50));
        // activeMotion: visually active but can tolerate mild throttle
        const activeMotion = this.state === 'moving' || this.state === 'working' || this.state === 'socializing';
        const superDense = activeCount >= 75;
        const dense = activeCount >= 60;
        const busy = activeCount >= 44;
        // minAnimStep: how many seconds to skip between animation updates
        let minAnimStep = 0;
        if (superDense) {
            minAnimStep = animUrgent ? 0 : activeMotion ? 0.033 : 0.083;
        } else if (dense) {
            minAnimStep = animUrgent ? 0 : activeMotion ? 0.025 : 0.05;
        } else if (busy) {
            minAnimStep = animUrgent ? 0 : 0.033;
        }
        const profile = {
            activeCount,
            isSelected,
            urgent: needsUrgent,
            minAnimStep,
            bubbleMinIntervalMs: superDense ? (needsUrgent ? 120 : 350) : dense ? (needsUrgent ? 90 : 220) : busy ? (needsUrgent ? 70 : 140) : 0
        };
        this._perfProfileCache = profile;
        this._perfProfileCacheTs = now;
        return profile;
    }

    updateAnimations(deltaTime) {
        const effectsEnabled = !(typeof window !== 'undefined' && window.showEffects === false);
        if (!effectsEnabled && this._scenePulseTimeout) {
            this.resetVisualEffects();
        }
        const perfProfile = this.getVisualPerfProfile();

        // Dig animation override — must run BEFORE the throttle guard so the arms
        // animate the same frame the block is removed, not after the next throttle window.
        if ((this._digAnimTimer || 0) > 0 && this.body) {
            this._digAnimTimer -= deltaTime;
            if (!this._digPhase) this._digPhase = 0;
            this._digPhase += deltaTime * 8.0;
            const digSwing = Math.sin(this._digPhase);
            const _tgt = this._digAnimTarget || (this.action && this.action.target) || null;
            const _tgtDy = _tgt ? (_tgt.y - this.gridPos.y) : 0;
            if (_tgtDy < 0) {
                this.leftArm.rotation.x  =  0.70 + digSwing * 0.80;
                this.rightArm.rotation.x =  0.70 + digSwing * 0.80;
                if (this.leftForearm)  this.leftForearm.rotation.x  = 0.30 + digSwing * 0.45;
                if (this.rightForearm) this.rightForearm.rotation.x = 0.30 + digSwing * 0.45;
                this.body.rotation.x =  0.35 + digSwing * 0.20;
                this.head.rotation.x =  0.30 - digSwing * 0.08;
            } else {
                this.leftArm.rotation.x  = -0.70 - digSwing * 1.00;
                this.rightArm.rotation.x = -0.70 - digSwing * 1.00;
                if (this.leftForearm)  this.leftForearm.rotation.x  = digSwing > 0 ? digSwing * 0.60 : 0;
                if (this.rightForearm) this.rightForearm.rotation.x = digSwing > 0 ? digSwing * 0.60 : 0;
                this.body.rotation.x = digSwing > 0 ? digSwing * 0.30 : 0;
                this.head.rotation.x = -0.18 + digSwing * 0.08;
            }
            this.bobTime += deltaTime * 5;
            const digBob = Math.abs(digSwing) * 0.025;
            this.body.position.y = (this._bodyRow1RestY ?? 0.630) + digBob;
            if (this.pelvis) this.pelvis.position.y = (this._bodyRow2RestY ?? 0.445) + digBob;
            if (!this.actionAnim.active) this.body.scale.y = 1.0;
            return; // skip throttle and state-based animation while digging
        }

        if (perfProfile.minAnimStep > 0) {
            // Stagger initial accumulator to avoid thundering herd (all chars firing same frame)
            if (!this._animStepSeeded) {
                this._animStepSeeded = true;
                this._visualUpdateAccumulator = Math.random() * perfProfile.minAnimStep;
            }
            this._visualUpdateAccumulator += deltaTime;
            if (this._visualUpdateAccumulator < perfProfile.minAnimStep) return;
            deltaTime = this._visualUpdateAccumulator;
            this._visualUpdateAccumulator = 0;
        } else {
            this._animStepSeeded = false;
            this._visualUpdateAccumulator = 0;
        }
        // --- Enhanced Blinking logic ---
        if (!this.blinkTimer) this.blinkTimer = 0;
        if (!this.blinkInterval) this.blinkInterval = 1.5 + Math.random() * 2; // More varied intervals
        this.blinkTimer += deltaTime;

        // State-based blinking frequency
        let blinkModifier = 1.0;
        if (this.state === 'socializing') blinkModifier = 0.7; // More frequent when social
        else if (this.state === 'resting') blinkModifier = 3.0; // Less frequent when resting
        else if (this.needs && this.needs.energy < 30) blinkModifier = 0.5; // Very frequent when tired

        if (this.blinkTimer > this.blinkInterval * blinkModifier) {
            this.eyeMeshes.forEach(e => e.visible = false);
            if (!this.blinking) {
                this.blinking = true;
                // Varied blink duration based on state
                const blinkDuration = this.state === 'resting' ? 0.3 : 0.12;
                this.blinkEnd = this.blinkTimer + blinkDuration;
            }
        }
        if (this.blinking && this.blinkTimer > this.blinkEnd) {
            this.eyeMeshes.forEach(e => e.visible = true);
            this.blinking = false;
            this.blinkInterval = 1.5 + Math.random() * 2;
            this.blinkTimer = 0;
        }

        // --- Breathing (subtle body scale) ---
        if (!this._breathPhase) this._breathPhase = Math.random() * Math.PI * 2;
    this._breathPhase += deltaTime * (this._breathRate || 0.8);
    const breathMul = (typeof window !== 'undefined' && window.breathAmpMultiplier) ? window.breathAmpMultiplier : 1.0;
    const breathScale = 1 + ((this._breathAmp || 0.025) * breathMul) * Math.sin(this._breathPhase);
        // Slightly squash/stretch on Y and compensate X/Z
        if (this.body) {
            this.body.scale.set(1 / Math.sqrt(breathScale), breathScale, 1 / Math.sqrt(breathScale));
        }

        // --- Head look smoothing and idle glances ---
        // Decide look target: prioritize action target, then nearest interesting object (food/char)
        if (!this._lookTargetPos || (this.state === 'idle' && this._idleGlanceTimer <= 0)) {
            if (this.action && this.action.target && this.action.target.x !== undefined) {
                this._lookTargetPos = { ...this.action.target };
            } else if (this.state === 'idle') {
                // idle glance: occasionally look at a nearby char or food
                if (this._idleGlanceTimer <= 0) {
                    // find nearby char or food using spatial runtime (O(1) bucket lookup)
                    let found = null;
                    const _glanceRuntime = Character.getLiveCharacterRuntime();
                    const sx = Math.floor(this.gridPos.x / 4);
                    const sz = Math.floor(this.gridPos.z / 4);
                    const sy = Math.floor(this.gridPos.y / 2);
                    outer: for (let bx = sx - 1; bx <= sx + 1; bx++) {
                        for (let bz = sz - 1; bz <= sz + 1; bz++) {
                            const bucket = _glanceRuntime.spatialBuckets?.get(`${bx},${sy},${bz}`);
                            if (!bucket) continue;
                            for (const c of bucket) {
                                if (c.id === this.id) continue;
                                const dist = Math.abs(this.gridPos.x - c.gridPos.x) + Math.abs(this.gridPos.z - c.gridPos.z);
                                if (dist <= 4) { found = c; break outer; }
                            }
                        }
                    }
                    if (found) this._lookTargetPos = { ...found.gridPos };
                    else {
                        // look at random nearby offset
                        const rx = this.gridPos.x + (Math.random() * 3 - 1.5);
                        const rz = this.gridPos.z + (Math.random() * 3 - 1.5);
                        this._lookTargetPos = { x: rx, y: this.gridPos.y, z: rz };
                    }
                    this._lookHoldTimer = 0.6 + Math.random() * 1.2;
                    this._idleGlanceTimer = this._idleGlanceInterval;
                }
            }
        }

        // decrement idle timer
        this._idleGlanceTimer -= deltaTime;

        // Smoothly lerp head rotation toward look target if present
        if (this._lookTargetPos && this.head) {
            // compute desired angle on Y axis
            const worldTarget = gridToWorldPosition({
                x: this._lookTargetPos.x,
                y: this._lookTargetPos.y || this.gridPos.y,
                z: this._lookTargetPos.z
            });
            const headWorldPos = simIO().getWorldPosition(this.head);
            const dir = worldTarget.clone().sub(headWorldPos);
            if (dir.lengthSq() > 0.0001) {
                let desired = Math.atan2(dir.x, dir.z);
                // Clamp desired to ±1.2 rad relative to body FIRST, then lerp
                // (clamping after lerp caused snap-jumps when body turned sharply)
                const _maxHeadTurn = 1.2;
                const _bodyY = this._bodyYaw !== undefined ? this._bodyYaw : (this.body ? this.body.rotation.y : 0);
                let _desiredRel = desired - _bodyY;
                while (_desiredRel > Math.PI)  _desiredRel -= Math.PI * 2;
                while (_desiredRel < -Math.PI) _desiredRel += Math.PI * 2;
                _desiredRel = Math.max(-_maxHeadTurn, Math.min(_maxHeadTurn, _desiredRel));
                // head.rotation.y is in mesh-LOCAL space; drive it toward _desiredRel (the local offset)
                desired = _desiredRel;
                // Short-arc lerp from current head.rotation.y toward clamped desired
                let current = this.head.rotation.y;
                let _lookDelta = desired - current;
                while (_lookDelta > Math.PI)  _lookDelta -= Math.PI * 2;
                while (_lookDelta < -Math.PI) _lookDelta += Math.PI * 2;
                // apply look lerp multiplier (live-tunable)
                const lookMul = (typeof window !== 'undefined' && window.lookLerpMultiplier) ? window.lookLerpMultiplier : 1.0;
                const lerp = (this._lookLerp || 0.12) * Math.min(2.0, Math.max(0.1, lookMul));
                this.head.rotation.y = current + _lookDelta * lerp;

                // Head pitch: look up/down based on vertical component
                // Suppress for golem — boulder head tilts unnaturally with look-at pitch
                const pitchLerp = 0.06 * Math.min(2.0, Math.max(0.2, lookMul));
                const _isGolem = typeof window !== 'undefined' && window.ACTIVE_SKIN_ID === 'golem';
                if (_isGolem) {
                    // Gently restore head to neutral vertical angle
                    this.head.rotation.x += (0 - this.head.rotation.x) * pitchLerp;
                } else {
                    const maxPitch = 0.45; // radians (~26deg)
                    const horizDist = Math.sqrt(dir.x * dir.x + dir.z * dir.z) + 1e-6;
                    let desiredPitch = -Math.atan2(dir.y, horizDist) * 0.8; // invert for natural tilt
                    desiredPitch = Math.max(-maxPitch, Math.min(maxPitch, desiredPitch));
                    this.head.rotation.x += (desiredPitch - this.head.rotation.x) * pitchLerp;
                }

                // Eye micro-tracking: lazy-init base positions, then offset slightly toward target
                try {
                    if (this.leftEye && this.rightEye) {
                        if (!this._eyeBaseLeftPos) this._eyeBaseLeftPos = this.leftEye.position.clone();
                        if (!this._eyeBaseRightPos) this._eyeBaseRightPos = this.rightEye.position.clone();
                        const eyeMul = (typeof window !== 'undefined' && window.eyeAmpMultiplier) ? window.eyeAmpMultiplier : 1.0;
                        const ex = Math.max(-0.035, Math.min(0.035, dir.x * 0.02)) * eyeMul;
                        const ey = Math.max(-0.02, Math.min(0.02, dir.y * 0.02)) * eyeMul;
                        this.leftEye.position.x = this._eyeBaseLeftPos.x + ex;
                        this.rightEye.position.x = this._eyeBaseRightPos.x + ex;
                        this.leftEye.position.y = this._eyeBaseLeftPos.y + ey;
                        this.rightEye.position.y = this._eyeBaseRightPos.y + ey;
                    }
                } catch (e) {
                    // ignore eye adjustment errors
                }
            }
            // hold time countdown
            if (this._lookHoldTimer > 0) {
                this._lookHoldTimer -= deltaTime;
            } else {
                // release look after hold
                this._lookTargetPos = null;
            }
        }

        // Shadow scaling based on bob / height
        if (this.shadowMesh) {
            const shadowBase = (typeof window !== 'undefined' && window.shadowBaseScale) ? window.shadowBaseScale : 1.0;
            const h = (this.body && this.body.position) ? this.body.position.y : 0.25;
            const scale = Math.max(0.6, 1.0 - (h - 0.25) * 0.8) * shadowBase;
            this.shadowMesh.scale.set(scale, scale, scale);
            try {
                if (this.shadowMesh.material && this.shadowMesh.material.opacity !== undefined) {
                    this.shadowMesh.material.opacity = Math.max(0.08, Math.min(0.5, 0.25 * scale));
                }
            } catch (e) {}
        }

        // --- Enhanced Facial expression (eyes/mouth color/shape) ---
        if (this.state === 'dead') {
            this.eyeMaterial.color.set(0x888888);
        } else if (this.state === 'resting') {
            this.eyeMaterial.color.set(0x2222ff);
            // Sleepy eye effect - slightly smaller
            this.leftEye.scale.y = 0.7 + Math.sin(this.bobTime * 0.5) * 0.1;
            this.rightEye.scale.y = 0.7 + Math.sin(this.bobTime * 0.5) * 0.1;
        } else if (this.state === 'socializing') {
            this.eyeMaterial.color.set(0xff33cc);
            // Excited eyes - slightly larger
            this.leftEye.scale.set(1.2, 1.2, 1.2);
            this.rightEye.scale.set(1.2, 1.2, 1.2);
        } else if (this.needs && this.needs.hunger < 30) {
            this.eyeMaterial.color.set(0xff0000);
            // Tired/hungry eyes
            this.leftEye.scale.y = 0.8;
            this.rightEye.scale.y = 0.8;
        } else if (this.needs && this.needs.energy < 30) {
            this.eyeMaterial.color.set(0x00aaff);
            // Very tired eyes
            this.leftEye.scale.y = 0.6 + Math.sin(this.bobTime) * 0.1;
            this.rightEye.scale.y = 0.6 + Math.sin(this.bobTime) * 0.1;
        } else if (this.needs && this.needs.social < 30) {
            this.eyeMaterial.color.set(0x00ff00);
            // Lonely eyes
            this.leftEye.scale.set(0.9, 0.9, 0.9);
            this.rightEye.scale.set(0.9, 0.9, 0.9);
        } else if (this._nearEnemy) {
            // 近接敵: オレンジ目 + 眉をしかめた形 (Y方向に引き伸ばして睨み顔)
            this.eyeMaterial.color.set(0xff6600);
            this.leftEye.scale.set(1.0, 1.4, 1.0);
            this.rightEye.scale.set(1.0, 1.4, 1.0);
        } else if (!this.groupId && this.needs && this.needs.safety < 60) {
            // 孤立: 薄紫の目 + 少し小さく (不安感)
            this.eyeMaterial.color.set(0x9988bb);
            this.leftEye.scale.set(0.82, 0.82, 0.82);
            this.rightEye.scale.set(0.82, 0.82, 0.82);
        } else {
            this.eyeMaterial.color.set(0x000000);
            // Normal eyes
            this.leftEye.scale.set(1.0, 1.0, 1.0);
            this.rightEye.scale.set(1.0, 1.0, 1.0);
        }
        // Enhanced Mouth color/shape with subtle animation
        if (this.state === 'dead') {
            this.mouth.material.color.set(0x888888);
            this.mouth.rotation.z = Math.PI; // frown
        } else if (this.state === 'resting') {
            this.mouth.material.color.set(0x2222ff);
            this.mouth.rotation.z = Math.sin(this.bobTime * 0.3) * 0.1; // Subtle breathing
        } else if (this.state === 'socializing') {
            this.mouth.material.color.set(0xff33cc);
            this.mouth.rotation.z = Math.sin(this.bobTime * 2) * 0.2; // Talking animation
            this.mouth.scale.x = 1.0 + Math.sin(this.bobTime * 3) * 0.1; // Mouth movement
        } else if (this.needs && this.needs.hunger < 30) {
            this.mouth.material.color.set(0xff0000);
            this.mouth.rotation.z = Math.PI * 0.7 + Math.sin(this.bobTime) * 0.1; // Sad with slight movement
        } else if (this.needs && this.needs.energy < 30) {
            this.mouth.material.color.set(0x00aaff);
            this.mouth.rotation.z = Math.PI * 0.5;
            this.mouth.scale.y = 0.8; // Tired mouth
        } else if (this.needs && this.needs.social < 30) {
            this.mouth.material.color.set(0x00ff00);
            this.mouth.rotation.z = Math.PI * 0.2 + Math.sin(this.bobTime * 0.5) * 0.05;
        } else {
            this.mouth.material.color.set(0x222222);
            this.mouth.rotation.z = Math.sin(this.bobTime * 0.2) * 0.02; // Very subtle default movement
            this.mouth.scale.set(1.0, 1.0, 1.0); // Reset scale
        }

        // --- Body animation: more charming/expressive ---
        if (this.state === 'idle') {
            // Ethereal idle float
            this.bobTime += deltaTime * 1.8;
            const bob = Math.sin(this.bobTime) * 0.020;
            this.body.position.y = (this._bodyRow1RestY ?? 0.630) + bob;
            if (this.pelvis)       this.pelvis.position.y       = (this._bodyRow2RestY ?? 0.445) + bob;
            if (this.leftThigh)    this.leftThigh.position.y    = (this._bodyRow3RestY ?? 0.325) + bob;
            if (this.rightThigh)   this.rightThigh.position.y   = (this._bodyRow3RestY ?? 0.325) + bob;
            if (this.leftShin)     this.leftShin.position.y     = (this._bodyRow4RestY ?? 0.175) + bob;
            if (this.rightShin)    this.rightShin.position.y    = (this._bodyRow4RestY ?? 0.175) + bob;
            if (this.leftFoot)     this.leftFoot.position.y     = (this._bodyRow5RestY ?? 0.045) + bob;
            if (this.rightFoot)    this.rightFoot.position.y    = (this._bodyRow5RestY ?? 0.045) + bob;
            if (this.leftArm)      this.leftArm.position.y      = (this._armRestY     ?? 0.660) + bob;
            if (this.rightArm)     this.rightArm.position.y     = (this._armRestY     ?? 0.660) + bob;
            if (this.leftForearm)  this.leftForearm.position.y  = (this._forearmRestY ?? 0.505) + bob;
            if (this.rightForearm) this.rightForearm.position.y = (this._forearmRestY ?? 0.505) + bob;
            const wiggle = Math.sin(this.bobTime * 0.7) * 0.08;
            this.head.position.y = (this._headRestY ?? 1.01) + bob * 0.7;
            this.mesh.rotation.z = wiggle * 0.5;
            // Arms: gentle sway
            this.leftArm.rotation.y  =  Math.sin(this.bobTime * 0.7) * 0.10;
            this.rightArm.rotation.y = -Math.sin(this.bobTime * 0.7) * 0.10;
            // Wing flap
            if (this.leftWingUpper)  this.leftWingUpper.rotation.z  =  Math.sin(this.bobTime * 1.2) * 0.25 + 0.12;
            if (this.rightWingUpper) this.rightWingUpper.rotation.z = -Math.sin(this.bobTime * 1.2) * 0.25 - 0.12;
            if (this.leftWingLower)  this.leftWingLower.rotation.z  =  Math.sin(this.bobTime * 1.0) * 0.18;
            if (this.rightWingLower) this.rightWingLower.rotation.z = -Math.sin(this.bobTime * 1.0) * 0.18;
            // Head: expressive tilt
            this.head.rotation.z = Math.sin(this.bobTime * 0.5) * 0.12;
        } else if (this.state === 'moving') {
            // Step-synced walk bob and arm swing (M5: distinct wandering stroll vs purposeful march;
            // smoothly damps limbs during hesitation/glance pauses without disturbing climb/drop hops).
            const globalStepFreq = (typeof window !== 'undefined' && window.stepFreqMultiplier) ? (window.stepFreqMultiplier) : 1.0;
            const breathMul = (typeof window !== 'undefined' && window.breathAmpMultiplier) ? (window.breathAmpMultiplier) : 1.0;
            const lookMul = (typeof window !== 'undefined' && window.lookLerpMultiplier) ? (window.lookLerpMultiplier) : 1.0;
            const isPausedInMove = (this._microPauseTimer > 0) || (this._arrivalDelay > 0);
            const isPurposeful = this._isPurposefulAction();
            // M5 gait cadence multipliers (Hardcode Policy: visual-only animation styling)
            const gaitFreqMul  = isPurposeful ? 1.10 : 0.82;
            const gaitSwingMul = isPurposeful ? 1.12 : 0.78;
            const gaitSwayMul  = isPurposeful ? 0.85 : 1.18;

            if (isPausedInMove) {
                // Standing briefly during M2 hesitation or M5 curious glance: relax limbs while head tracks look target.
                this.mesh.rotation.z *= 0.82;
                this.leftArm.rotation.x  *= 0.82;
                this.rightArm.rotation.x *= 0.82;
                this.leftArm.rotation.y  *= 0.82;
                this.rightArm.rotation.y *= 0.82;
                this.body.rotation.x     *= 0.82;
                if (this.leftThigh)  this.leftThigh.position.z  *= 0.80;
                if (this.rightThigh) this.rightThigh.position.z *= 0.80;
                if (this.leftShin)   this.leftShin.position.z   *= 0.80;
                if (this.rightShin)  this.rightShin.position.z  *= 0.80;
                if (this.leftFoot)   this.leftFoot.position.z   *= 0.80;
                if (this.rightFoot)  this.rightFoot.position.z  *= 0.80;
            } else {
                // advance step phase proportional to movement speed & gait cadence
                const speed = Math.min(1.5, Math.max(0.0, this.movementSpeed || 1.0));
                const stepAdvance = deltaTime * (this._stepFreqBase * globalStepFreq * gaitFreqMul) * (speed / 1.5);
                this._stepPhase += stepAdvance;
                const step = Math.sin(this._stepPhase + this._stepOffset);
                // vertical bob and lateral sway
                const walkBob = Math.abs(step) * (this._stepAmp || 0.1) * (isPurposeful ? 1.05 : 0.88);
                const sway = Math.sin(this._stepPhase * 0.5) * (this._swayAmp || 0.06) * gaitSwayMul;
                this.body.position.y = (this._bodyRow1RestY ?? 0.630) + walkBob;
                if (this.pelvis)      this.pelvis.position.y      = (this._bodyRow2RestY ?? 0.445) + walkBob;
                // Leg swing (Z-axis)
                const legSwing = Math.sin(this._stepPhase) * 0.05 * gaitSwingMul;
                if (this.leftThigh)  { this.leftThigh.position.y  = (this._bodyRow3RestY ?? 0.325) + walkBob; this.leftThigh.position.z   =  legSwing; }
                if (this.rightThigh) { this.rightThigh.position.y = (this._bodyRow3RestY ?? 0.325) + walkBob; this.rightThigh.position.z  = -legSwing; }
                if (this.leftShin)   { this.leftShin.position.y   = (this._bodyRow4RestY ?? 0.175) + walkBob; this.leftShin.position.z    =  legSwing * 0.7; }
                if (this.rightShin)  { this.rightShin.position.y  = (this._bodyRow4RestY ?? 0.175) + walkBob; this.rightShin.position.z   = -legSwing * 0.7; }
                if (this.leftFoot)   { this.leftFoot.position.y   = (this._bodyRow5RestY ?? 0.045) + walkBob; this.leftFoot.position.z    =  legSwing * 0.5; }
                if (this.rightFoot)  { this.rightFoot.position.y  = (this._bodyRow5RestY ?? 0.045) + walkBob; this.rightFoot.position.z   = -legSwing * 0.5; }
                if (this.leftArm)      this.leftArm.position.y      = (this._armRestY     ?? 0.660) + walkBob;
                if (this.rightArm)     this.rightArm.position.y     = (this._armRestY     ?? 0.660) + walkBob;
                if (this.leftForearm)  this.leftForearm.position.y  = (this._forearmRestY ?? 0.505) + walkBob;
                if (this.rightForearm) this.rightForearm.position.y = (this._forearmRestY ?? 0.505) + walkBob;
                this.head.position.y = (this._headRestY ?? 1.01) + Math.sin(this._stepPhase + 1) * 0.05;
                this.mesh.rotation.z = sway;
                // arms swing opposite phase + gentle spread
                this.leftArm.rotation.x  =  Math.sin(this._stepPhase) * 0.45 * gaitSwingMul;
                this.rightArm.rotation.x = -Math.sin(this._stepPhase) * 0.45 * gaitSwingMul;
                this.leftArm.rotation.y  =  Math.sin(this._stepPhase * 0.5) * 0.15;
                this.rightArm.rotation.y = -Math.sin(this._stepPhase * 0.5) * 0.15;
                // Head: expressive tilt
                this.head.rotation.z = Math.sin(this._stepPhase * 0.7) * (isPurposeful ? 0.11 : 0.16);
            }
            // --- Climb / descend pose overlay (preserved intact for hop & gravity feel) ---
            const _nextNode = this.path && this.path.length > 0 ? this.path[0] : null;
            const _stepDy = _nextNode ? _nextNode.y - this.gridPos.y : 0;
            if (_stepDy > 0) {
                // Climbing: leading knee lifts, arms reach forward, body leans in
                if (this.leftThigh)  this.leftThigh.rotation.x  =  0.70;
                if (this.leftShin)   this.leftShin.rotation.x   = -0.40;
                if (this.rightThigh) this.rightThigh.rotation.x = -0.30;
                if (this.rightShin)  this.rightShin.rotation.x  =  0.15;
                this.leftArm.rotation.x  = -0.55;
                this.rightArm.rotation.x = -0.35;
                this.body.rotation.x     =  0.22;
            } else if (_stepDy < 0) {
                // Descending: arms spread for balance, head dips toward step
                this.leftArm.rotation.z  =  0.45;
                this.rightArm.rotation.z = -0.45;
                this.body.rotation.x     = -0.10;
                this.head.rotation.x    +=  0.15;
            } else {
                // Flat movement: smoothly damp any residual climb rotations;
                // purposeful march keeps a subtle forward intent lean (+0.07 rad) while moving.
                if (this.leftThigh)  this.leftThigh.rotation.x  *= 0.75;
                if (this.leftShin)   this.leftShin.rotation.x   *= 0.75;
                if (this.rightThigh) this.rightThigh.rotation.x *= 0.75;
                if (this.rightShin)  this.rightShin.rotation.x  *= 0.75;
                this.leftArm.rotation.z  *= 0.75;
                this.rightArm.rotation.z *= 0.75;
                const flatLean = (!isPausedInMove && isPurposeful) ? 0.07 : 0;
                this.body.rotation.x += (flatLean - this.body.rotation.x) * 0.25;
            }
        } else {
            // Smoothly return to neutral pose
            this.mesh.rotation.z *= 0.85;
            this.leftArm.rotation.x  *= 0.85;
            this.rightArm.rotation.x *= 0.85;
            this.leftArm.rotation.y  *= 0.85;
            this.rightArm.rotation.y *= 0.85;
            this.leftArm.rotation.z  *= 0.85;
            this.rightArm.rotation.z *= 0.85;
            this.body.rotation.x     *= 0.85;
            if (this.leftThigh)  this.leftThigh.rotation.x  *= 0.85;
            if (this.rightThigh) this.rightThigh.rotation.x *= 0.85;
            if (this.leftShin)   this.leftShin.rotation.x   *= 0.85;
            if (this.rightShin)  this.rightShin.rotation.x  *= 0.85;
            this.body.position.y += ((this._bodyRow1RestY ?? 0.630) - this.body.position.y) * 0.2;
            if (this.pelvis)      this.pelvis.position.y      += ((this._bodyRow2RestY ?? 0.445) - this.pelvis.position.y)      * 0.2;
            if (this.leftThigh)   { this.leftThigh.position.y  += ((this._bodyRow3RestY ?? 0.325) - this.leftThigh.position.y)  * 0.2; this.leftThigh.position.z  *= 0.80; }
            if (this.rightThigh)  { this.rightThigh.position.y += ((this._bodyRow3RestY ?? 0.325) - this.rightThigh.position.y) * 0.2; this.rightThigh.position.z *= 0.80; }
            if (this.leftShin)    { this.leftShin.position.y   += ((this._bodyRow4RestY ?? 0.175) - this.leftShin.position.y)   * 0.2; this.leftShin.position.z   *= 0.80; }
            if (this.rightShin)   { this.rightShin.position.y  += ((this._bodyRow4RestY ?? 0.175) - this.rightShin.position.y)  * 0.2; this.rightShin.position.z  *= 0.80; }
            if (this.leftFoot)    { this.leftFoot.position.y   += ((this._bodyRow5RestY ?? 0.045) - this.leftFoot.position.y)   * 0.2; this.leftFoot.position.z   *= 0.80; }
            if (this.rightFoot)   { this.rightFoot.position.y  += ((this._bodyRow5RestY ?? 0.045) - this.rightFoot.position.y)  * 0.2; this.rightFoot.position.z  *= 0.80; }
            if (this.leftArm)     this.leftArm.position.y      += ((this._armRestY     ?? 0.660) - this.leftArm.position.y)      * 0.2;
            if (this.rightArm)    this.rightArm.position.y     += ((this._armRestY     ?? 0.660) - this.rightArm.position.y)     * 0.2;
            if (this.leftForearm) this.leftForearm.position.y  += ((this._forearmRestY ?? 0.505) - this.leftForearm.position.y)  * 0.2;
            if (this.rightForearm)this.rightForearm.position.y += ((this._forearmRestY ?? 0.505) - this.rightForearm.position.y) * 0.2;
            // Dampen wing rotations
            if (this.leftWingUpper)  this.leftWingUpper.rotation.z  *= 0.85;
            if (this.rightWingUpper) this.rightWingUpper.rotation.z *= 0.85;
            if (this.leftWingLower)  this.leftWingLower.rotation.z  *= 0.85;
            if (this.rightWingLower) this.rightWingLower.rotation.z *= 0.85;
            this.head.position.y += ((this._headRestY ?? 1.01) - this.head.position.y) * 0.2;
            this.head.rotation.z *= 0.85;
            // Gently return head pitch to neutral when not actively looking
            if (!this._lookTargetPos) this.head.rotation.x *= 0.85;
        }

        // Action squash/stretch
        if (this.actionAnim && this.actionAnim.active) {
            this.actionAnim.timer -= deltaTime;
            const phase = 1.0 - (this.actionAnim.timer / this.actionAnim.duration);
            const scale = 1.0 - Math.sin(phase * Math.PI) * 0.3;
            this.body.scale.set(1 + (1 - scale) * 0.5, scale, 1 + (1 - scale) * 0.5);
            if (this.actionAnim.timer <= 0) { this.actionAnim.active = false; this.body.scale.set(1, 1, 1); }
        }

        // State-specific body animations
        if (this.state === 'resting') {
            // Sleeping pose: lowered body, closed eyes occasionally
            this.body.scale.y = 0.6;
            this.head.rotation.x = Math.sin(this.bobTime * 0.5) * 0.1;
            // Slow, deep breathing
            const breathe = Math.sin(this.bobTime * 0.8) * 0.03;
            this.body.scale.x = 1.0 + breathe;
            this.body.scale.z = 1.0 + breathe;
        } else if (this.state === 'moving') {
            // Cute squash/stretch: squash at landing, stretch at peak
            if (!this.actionAnim.active) {
                const t = Math.abs(Math.sin(this._stepPhase + this._stepOffset));
                this.body.scale.y = 0.88 + t * 0.26; // 0.88 squash → 1.14 stretch
                this.body.scale.x = this.body.scale.z = 1.0 + (1.0 - t) * 0.08;
            }
        } else if (this.state === 'socializing') {
            // Calm, content stillness — mostly still and happy-looking, punctuated by
            // occasional 'chat' micro-gestures (see updateMicroGesture) for arm-wave
            // punctuation, rather than continuous frantic bouncing throughout the talk.
            this.bobTime += deltaTime * 1.0;
            const contentSway = Math.sin(this.bobTime) * 0.010;
            this.body.position.y = (this._bodyRow1RestY ?? 0.630) + contentSway;
            if (this.pelvis)      this.pelvis.position.y      = (this._bodyRow2RestY ?? 0.445) + contentSway;
            if (this.leftThigh)   this.leftThigh.position.y   = (this._bodyRow3RestY ?? 0.325);
            if (this.rightThigh)  this.rightThigh.position.y  = (this._bodyRow3RestY ?? 0.325);
            if (this.leftShin)    this.leftShin.position.y    = (this._bodyRow4RestY ?? 0.175);
            if (this.rightShin)   this.rightShin.position.y   = (this._bodyRow4RestY ?? 0.175);
            if (this.leftFoot)    this.leftFoot.position.y    = (this._bodyRow5RestY ?? 0.045);
            if (this.rightFoot)   this.rightFoot.position.y   = (this._bodyRow5RestY ?? 0.045);
            if (this.leftArm)     this.leftArm.position.y     = (this._armRestY     ?? 0.660);
            if (this.rightArm)    this.rightArm.position.y    = (this._armRestY     ?? 0.660);
            if (this.leftForearm) this.leftForearm.position.y = (this._forearmRestY ?? 0.505);
            if (this.rightForearm)this.rightForearm.position.y= (this._forearmRestY ?? 0.505);
            this.head.position.y = (this._headRestY ?? 1.01) + contentSway;
            // Relax any lingering rotation carried over from walking in (arm swing, leg
            // lift, wing flutter) instead of leaving it frozen mid-stride.
            this.leftArm.rotation.x  *= 0.85; this.rightArm.rotation.x  *= 0.85;
            this.leftArm.rotation.y  *= 0.85; this.rightArm.rotation.y  *= 0.85;
            if (this.leftThigh)  this.leftThigh.rotation.x  *= 0.85;
            if (this.rightThigh) this.rightThigh.rotation.x *= 0.85;
            if (this.leftShin)   this.leftShin.rotation.x   *= 0.85;
            if (this.rightShin)  this.rightShin.rotation.x  *= 0.85;
            if (this.leftWingUpper)  this.leftWingUpper.rotation.z  *= 0.85;
            if (this.rightWingUpper) this.rightWingUpper.rotation.z *= 0.85;
            if (this.leftWingLower)  this.leftWingLower.rotation.z  *= 0.85;
            if (this.rightWingLower) this.rightWingLower.rotation.z *= 0.85;
            // Gentle content head tilt (no frantic nodding)
            this.head.rotation.x = Math.sin(this.bobTime * 0.6) * 0.04;
            if (!this.actionAnim.active) this.body.scale.y = 1.0;
        } else if (this.state === 'working') {
            // Dig animation fires when: (a) working state with dig action, OR
            // (b) _digAnimTimer > 0 (handled above, before state machine)
            const _isDigAction = this.action && (this.action.type === 'DESTROY_BLOCK' || this.action.type === 'CHOP_WOOD');
            if (_isDigAction) {
                if (this._digAnimTimer > 0) this._digAnimTimer -= deltaTime;
                // Dig / break animation: rhythm varies by target direction
                if (!this._digPhase) this._digPhase = 0;
                this._digPhase += deltaTime * 8.0; // ~4 strikes per second — energetic windmill swing
                const digSwing = Math.sin(this._digPhase);
                // Use stored dig target (set by destroyBlock) so direction stays correct
                // even when called from non-working-state paths
                const _tgt = this._digAnimTarget || (this.action && this.action.target) || null;
                // dy < 0 → target is below (floor dig), dy === 0 → sideways, dy > 0 → overhead
                const _tgtDy = _tgt ? (_tgt.y - this.gridPos.y) : 0;
                if (_tgtDy < 0) {
                    // Digging downward: arms swing down in front, body bends over
                    this.leftArm.rotation.x  =  0.70 + digSwing * 0.80;
                    this.rightArm.rotation.x =  0.70 + digSwing * 0.80;
                    if (this.leftForearm)  this.leftForearm.rotation.x  = 0.30 + digSwing * 0.45;
                    if (this.rightForearm) this.rightForearm.rotation.x = 0.30 + digSwing * 0.45;
                    this.body.rotation.x =  0.35 + digSwing * 0.20;
                    this.head.rotation.x =  0.30 - digSwing * 0.08;
                } else {
                    // Sideways / overhead strike: arms raise and thrust forward
                    this.leftArm.rotation.x  = -0.70 - digSwing * 1.00;
                    this.rightArm.rotation.x = -0.70 - digSwing * 1.00;
                    if (this.leftForearm)  this.leftForearm.rotation.x  = digSwing > 0 ? digSwing * 0.60 : 0;
                    if (this.rightForearm) this.rightForearm.rotation.x = digSwing > 0 ? digSwing * 0.60 : 0;
                    this.body.rotation.x = digSwing > 0 ? digSwing * 0.30 : 0;
                    this.head.rotation.x = -0.18 + digSwing * 0.08;
                }
                // Body bob common to all dig directions
                this.bobTime += deltaTime * 5;
                const digBob = Math.abs(digSwing) * 0.025;
                this.body.position.y = (this._bodyRow1RestY ?? 0.630) + digBob;
                if (this.pelvis) this.pelvis.position.y = (this._bodyRow2RestY ?? 0.445) + digBob;
                if (!this.actionAnim.active) this.body.scale.y = 1.0;
            } else {
                this._digPhase = 0;
                // Focused work animation
                this.bobTime += deltaTime * 3;
            const workBob = Math.sin(this.bobTime) * 0.04;
            this.body.position.y = (this._bodyRow1RestY ?? 0.630) + workBob;
            if (this.pelvis)      this.pelvis.position.y      = (this._bodyRow2RestY ?? 0.445) + workBob;
            if (this.leftThigh)   this.leftThigh.position.y   = (this._bodyRow3RestY ?? 0.325) + workBob;
            if (this.rightThigh)  this.rightThigh.position.y  = (this._bodyRow3RestY ?? 0.325) + workBob;
            if (this.leftShin)    this.leftShin.position.y    = (this._bodyRow4RestY ?? 0.175) + workBob;
            if (this.rightShin)   this.rightShin.position.y   = (this._bodyRow4RestY ?? 0.175) + workBob;
            if (this.leftFoot)    this.leftFoot.position.y    = (this._bodyRow5RestY ?? 0.045) + workBob;
            if (this.rightFoot)   this.rightFoot.position.y   = (this._bodyRow5RestY ?? 0.045) + workBob;
            if (this.leftArm)     this.leftArm.position.y     = (this._armRestY     ?? 0.660) + workBob;
            if (this.rightArm)    this.rightArm.position.y    = (this._armRestY     ?? 0.660) + workBob;
            if (this.leftForearm) this.leftForearm.position.y = (this._forearmRestY ?? 0.505) + workBob;
            if (this.rightForearm)this.rightForearm.position.y= (this._forearmRestY ?? 0.505) + workBob;
            this.head.position.y = (this._headRestY ?? 1.01) + workBob;
            // Concentrated head tilt
            this.head.rotation.z = Math.sin(this.bobTime * 0.3) * 0.05;
            this.head.rotation.x = -0.1; // Looking down
            if (!this.actionAnim.active) this.body.scale.y = 1.0;
            } // end dig/work split
        } else if (this.action && (this.action.type === 'COLLECT_FOOD' || this.action.type === 'EAT')) {
            // Food gathering: body reaches up, head looks down
            if (!this.actionAnim.active) this.body.scale.y = 1.10; // Stretched reach
            if (!this.actionAnim.active && this.head) this.head.scale.y = 0.95; // Head looks down
        } else if (this.action && (this.action.type === 'BUILD_HOME' || this.action.type === 'CHOP_WOOD' || this.action.type === 'DESTROY_BLOCK')) {
            // Construction work: pulse body for effort
            if (!this.actionAnim.active) {
                const buildPulse = 0.90 + Math.sin(this.bobTime * 3) * 0.15;
                this.body.scale.y = Math.max(0.85, Math.min(1.1, buildPulse));
            }
        } else if (this.needs && this.needs.hunger < 20) {
            // Weak, tired animation
            this.bobTime += deltaTime * 1.5;
            const weakness = Math.sin(this.bobTime * 0.5) * 0.02;
            this.body.position.y = (this._bodyRow1RestY ?? 0.630) - 0.03 + weakness;
            if (this.pelvis)      this.pelvis.position.y      = (this._bodyRow2RestY ?? 0.445) - 0.03 + weakness;
            if (this.leftThigh)   this.leftThigh.position.y   = (this._bodyRow3RestY ?? 0.325) - 0.03 + weakness;
            if (this.rightThigh)  this.rightThigh.position.y  = (this._bodyRow3RestY ?? 0.325) - 0.03 + weakness;
            if (this.leftShin)    this.leftShin.position.y    = (this._bodyRow4RestY ?? 0.175) - 0.03 + weakness;
            if (this.rightShin)   this.rightShin.position.y   = (this._bodyRow4RestY ?? 0.175) - 0.03 + weakness;
            if (this.leftFoot)    this.leftFoot.position.y    = (this._bodyRow5RestY ?? 0.045) - 0.03 + weakness;
            if (this.rightFoot)   this.rightFoot.position.y   = (this._bodyRow5RestY ?? 0.045) - 0.03 + weakness;
            if (this.leftArm)     this.leftArm.position.y     = (this._armRestY     ?? 0.660) - 0.03 + weakness;
            if (this.rightArm)    this.rightArm.position.y    = (this._armRestY     ?? 0.660) - 0.03 + weakness;
            if (this.leftForearm) this.leftForearm.position.y = (this._forearmRestY ?? 0.505) - 0.03 + weakness;
            if (this.rightForearm)this.rightForearm.position.y= (this._forearmRestY ?? 0.505) - 0.03 + weakness;
            this.head.position.y = (this._headRestY ?? 1.01) - 0.03 + weakness;
            this.mesh.rotation.z = Math.sin(this.bobTime * 0.3) * 0.03; // Slight swaying
            if (!this.actionAnim.active) this.body.scale.y = 0.95; // Slightly compressed
        } else if (!this.actionAnim.active) {
            this.body.scale.set(1.0, 1.0, 1.0); // Reset scale for other states
            if (this.head) this.head.scale.set(1.0, 1.0, 1.0);
        }

        // Personality-based micro-animations
        if (this.personality) {
            // Brave characters stand taller
            if (this.personality.bravery > 1.0) {
                this.body.scale.y *= 1.05;
                this.head.position.y += 0.02;
            }
            // Diligent characters have more controlled movements
            if (this.personality.diligence > 1.0) {
                const control = 0.8; // Reduce randomness
                this.mesh.rotation.z *= control;
                this.head.rotation.z *= control;
            }
        }

        const gesturePose = this.updateMicroGesture(deltaTime);
        if (gesturePose) {
            if (this.body) {
                this.body.position.y += gesturePose.bodyLift;
                this.body.scale.y *= gesturePose.scaleY;
            }
            if (this.head) {
                this.head.rotation.x += gesturePose.headX;
                this.head.rotation.z += gesturePose.headZ;
                // Apply gesture head scale if defined
                if (gesturePose.scaleYHead && gesturePose.scaleYHead !== 1.0) {
                    this.head.scale.y *= gesturePose.scaleYHead;
                }
            }
            if (this.leftArm) {
                this.leftArm.rotation.x += gesturePose.armX;
                this.leftArm.rotation.y += gesturePose.armY;
            }
            if (this.rightArm) {
                this.rightArm.rotation.x += gesturePose.armX;
                this.rightArm.rotation.y -= gesturePose.armY;
            }
            if (this.mesh) {
                this.mesh.rotation.z += gesturePose.lean;
            }
        }

        // ── Golem: suppress head pitch from all state animations above ─────────
        // Must run after the state animation blocks (which set head.rotation.x)
        // and before the life-stage block (which intentionally adds elder hunch).
        if (typeof window !== 'undefined' && window.ACTIVE_SKIN_ID === 'golem' && this.head) {
            this.head.rotation.x = 0;
        }

        // ── Golem life-stage visuals ────────────────────────────────────────
        // Only apply when the active skin is 'golem'.
        if (typeof window !== 'undefined' && window.ACTIVE_SKIN_ID === 'golem' && this.mesh) {
            const skin = getActiveSkin();
            if (skin && skin.id === 'golem') {
                const aging = this.getAgingProfile ? this.getAgingProfile() : null;
                const stage = aging ? aging.stage : 'adult';
                const lifeRatio = aging ? aging.lifeRatio : 0.5;

                // Target overall mesh scale per stage
                const targetScale = stage === 'child'  ? 0.52
                                  : stage === 'young'  ? 0.78
                                  : stage === 'adult'  ? 1.00
                                  : /* elder */          0.88; // slightly shrunken

                // Smooth lerp toward target scale (avoid pop on stage transition)
                if (!this._golemScaleX) this._golemScaleX = targetScale;
                this._golemScaleX += (targetScale - this._golemScaleX) * Math.min(1, deltaTime * 1.5);
                this.mesh.scale.setScalar(this._golemScaleX);

                // Elder: progressive forward hunch (body leans, head droops)
                if (stage === 'elder' && this.body && this.head) {
                    const hunch = Math.max(0, (lifeRatio - 0.72) / 0.28); // 0→1 across elder span
                    const smoothHunch = hunch * hunch * (3 - 2 * hunch);
                    this.body.rotation.x  = smoothHunch * 0.25;  // lean forward
                    this.head.rotation.x += smoothHunch * 0.20;  // extra nod down
                    this.mesh.rotation.z  = smoothHunch * 0.08;  // subtle lean
                } else if (stage === 'child') {
                    // Child: extra bounce amplitude — override bobTime scale
                    this._childBounceMul = 1.4;
                } else {
                    this._childBounceMul = 1.0;
                    if (stage !== 'elder' && this.body) this.body.rotation.x *= 0.9; // restore
                }
            }
        }

        // ── Non-golem life-stage visuals (scale + elder hunch) ───────────────
        // Mirrors the golem block above but applies to all other skins so that
        // child / young / adult / elder are visually distinct regardless of skin.
        if (typeof window !== 'undefined' && window.ACTIVE_SKIN_ID !== 'golem' && this.mesh) {
            const aging = this.getAgingProfile ? this.getAgingProfile() : null;
            if (aging) {
                const { stage, lifeRatio } = aging;
                const targetScale = stage === 'child'  ? 0.72
                                  : stage === 'young'  ? 0.90
                                  : stage === 'adult'  ? 1.00
                                  : /* elder */          0.92;

                if (!this._humanScaleX) this._humanScaleX = targetScale;
                this._humanScaleX += (targetScale - this._humanScaleX) * Math.min(1, deltaTime * 1.5);
                this.mesh.scale.setScalar(this._humanScaleX);

                if (stage === 'elder' && this.body) {
                    const hunch = Math.max(0, (lifeRatio - 0.72) / 0.28);
                    const smoothHunch = hunch * hunch * (3 - 2 * hunch);
                    this.body.rotation.x  = smoothHunch * 0.20;
                    if (this.head) this.head.rotation.x += smoothHunch * 0.15;
                    this.mesh.rotation.z  = smoothHunch * 0.06;
                } else {
                    if (this.body) this.body.rotation.x *= 0.9;
                    this.mesh.rotation.z *= 0.9;
                }
            }
        }

        // Body width: fat reserve visual — lean (fatReserve=0) → plump (fatReserve=fatReserveCap)
        // Applied to torso and pelvis X/Z scale only; overall mesh scale driven by life stage
        {
            const _fatReserveCapVis = (typeof window !== 'undefined' && window.fatReserveCap !== undefined) ? Number(window.fatReserveCap) : 50;
            const _fatW = 0.85 + 0.40 * ((this.fatReserve || 0) / _fatReserveCapVis);
            if (!this._bodyWidthScale) this._bodyWidthScale = _fatW;
            this._bodyWidthScale += (_fatW - this._bodyWidthScale) * Math.min(1, deltaTime * 0.3);
            if (this.body)   { this.body.scale.x   = this._bodyWidthScale; this.body.scale.z   = this._bodyWidthScale; }
            // Pregnancy belly: pelvis Y scale grows as pregnancy progresses
            if (this.pelvis) {
                this.pelvis.scale.x = this._bodyWidthScale;
                this.pelvis.scale.z = this._bodyWidthScale;
                if (this._pregnant && this._pregnancyTimer > 0) {
                    const _pregDurMin = (typeof window !== 'undefined' && window.pregnancyDurationMinSeconds !== undefined) ? Number(window.pregnancyDurationMinSeconds) : 30;
                    const _pregDurRange = (typeof window !== 'undefined' && window.pregnancyDurationRangeSeconds !== undefined) ? Number(window.pregnancyDurationRangeSeconds) : 30;
                    const _maxTimer = _pregDurMin + _pregDurRange; // belly-growth curve tracks the actual max duration
                    const _progress = Math.max(0, Math.min(1, 1 - (this._pregnancyTimer / _maxTimer)));
                    const _bellyTarget = 1.0 + _progress * 0.55;
                    if (!this._bellyScale) this._bellyScale = 1.0;
                    this._bellyScale += (_bellyTarget - this._bellyScale) * Math.min(1, deltaTime * 0.5);
                    this.pelvis.scale.y = this._bellyScale;
                } else {
                    if (!this._bellyScale) this._bellyScale = 1.0;
                    this._bellyScale += (1.0 - this._bellyScale) * Math.min(1, deltaTime * 0.5);
                    this.pelvis.scale.y = this._bellyScale;
                }
            }
        }

        // Cold exposure visual: body emissive lerps toward blue when freezing outdoors.
        // Uses emissive so the character's base color is never permanently modified.
        if (this.bodyMaterial) {
            if (!this._coldTint) this._coldTint = 0;
            const _coldTarget = this._coldExposed ? 1 : 0;
            this._coldTint += (_coldTarget - this._coldTint) * Math.min(1, deltaTime * 0.5);
            if (this._coldTint > 0.005) {
                if (!this.bodyMaterial.emissive) this.bodyMaterial.emissive = { r: 0, g: 0, b: 0, set: () => {} };
                if (typeof this.bodyMaterial.emissive.setRGB === 'function') {
                    this.bodyMaterial.emissive.setRGB(0.02, 0.06, 0.22 * this._coldTint);
                }
                this.bodyMaterial.emissiveIntensity = this._coldTint * 0.5;
            } else if (this.bodyMaterial.emissiveIntensity > 0) {
                this.bodyMaterial.emissiveIntensity = 0;
            }
        }

        // Disease visual: skin emissive lerps toward sickly yellow-green when infected.
        if (this.skinMaterial) {
            if (!this._sickTint) this._sickTint = 0;
            const _sickTarget = this._diseaseState === 'infected' ? 1 : 0;
            this._sickTint += (_sickTarget - this._sickTint) * Math.min(1, deltaTime * 0.6);
            if (this._sickTint > 0.005) {
                if (!this.skinMaterial.emissive) this.skinMaterial.emissive = { setRGB: () => {} };
                if (typeof this.skinMaterial.emissive.setRGB === 'function') {
                    this.skinMaterial.emissive.setRGB(0.04 * this._sickTint, 0.12 * this._sickTint, 0.0);
                }
                if (this.skinMaterial.emissiveIntensity !== undefined) {
                    this.skinMaterial.emissiveIntensity = this._sickTint * 0.6;
                }
            } else if (this.skinMaterial.emissiveIntensity > 0) {
                this.skinMaterial.emissiveIntensity = 0;
            }
        }

        // Normalize head.rotation.y to [-π, π] each frame to prevent unbounded accumulation
        if (this.head) {
            while (this.head.rotation.y > Math.PI)  this.head.rotation.y -= Math.PI * 2;
            while (this.head.rotation.y < -Math.PI) this.head.rotation.y += Math.PI * 2;
        }
        // Normalize arm rotations to prevent gesture += accumulation from causing full spins
        for (const arm of [this.leftArm, this.rightArm]) {
            if (!arm) continue;
            while (arm.rotation.y > Math.PI)  arm.rotation.y -= Math.PI * 2;
            while (arm.rotation.y < -Math.PI) arm.rotation.y += Math.PI * 2;
            while (arm.rotation.x > Math.PI)  arm.rotation.x -= Math.PI * 2;
            while (arm.rotation.x < -Math.PI) arm.rotation.x += Math.PI * 2;
        }
    }


    updateThoughtBubble(isNight, camera) {
        if (!this.thoughtBubble) return;
        const perfProfile = this.getVisualPerfProfile();
        const hideBubble = () => {
            this._lastBubbleVisible = false;
            this.thoughtBubble.setAttribute('data-show', 'false');
            this.thoughtBubble.style.display = 'none';
        };
        const applyTheme = (themeKey) => {
            if (this._lastBubbleTheme === themeKey) return;
            if (themeKey === 'love') {
                this.thoughtBubble.style.background = 'rgba(131, 24, 67, 0.82)';
                this.thoughtBubble.style.border = '1px solid rgba(249, 168, 212, 0.65)';
                this.thoughtBubble.style.color = '#fdf2f8';
            } else if (themeKey === 'danger') {
                this.thoughtBubble.style.background = 'rgba(153, 27, 27, 0.86)';
                this.thoughtBubble.style.border = '1px solid rgba(248, 113, 113, 0.75)';
                this.thoughtBubble.style.color = '#fef2f2';
            } else if (themeKey === 'isolated') {
                this.thoughtBubble.style.background = 'rgba(49, 46, 129, 0.78)';
                this.thoughtBubble.style.border = '1px solid rgba(167, 139, 250, 0.55)';
                this.thoughtBubble.style.color = '#eef2ff';
            } else {
                this.thoughtBubble.style.background = 'rgba(15, 23, 42, 0.74)';
                this.thoughtBubble.style.border = '1px solid rgba(148, 163, 184, 0.32)';
                this.thoughtBubble.style.color = '#f1f5f9';
            }
            this.thoughtBubble.style.borderRadius = '999px';
            this.thoughtBubble.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.28)';
            this.thoughtBubble.style.padding = '2px 7px';
            this.thoughtBubble.style.fontSize = '0.82rem';
            this._lastBubbleTheme = themeKey;
        };
        if (typeof window !== 'undefined' && window.showBubbles === false) {
            hideBubble();
            if (this.actionIconDiv) this.actionIconDiv.style.opacity = 0;
            return;
        }
        if (!this.mesh || this.mesh.visible === false || !camera || !this.iconAnchor) {
            hideBubble();
            return;
        }

        const now = Date.now();
        // --- ハートマーク優先表示 ---
        if (this.loveTimer > 0) {
            const canReuse = perfProfile.bubbleMinIntervalMs > 0
                && this._lastBubbleVisible
                && this._lastBubbleHtml === '❤️'
                && (now - this._lastBubbleRefreshTs) < perfProfile.bubbleMinIntervalMs;
            if (canReuse) return;
            if (!Character._cachedGameCanvas) Character._cachedGameCanvas = document.getElementById('gameCanvas');
            const pos = toScreenPosition(this.iconAnchor, camera, Character._cachedGameCanvas);
            if (!pos) {
                hideBubble();
                return;
            }
            if (this._lastBubbleHtml !== '❤️') this.thoughtBubble.textContent = '❤️';
            this.thoughtBubble.setAttribute('data-show', 'true');
            this.thoughtBubble.style.display = '';
            this.thoughtBubble.style.left = `${pos.x}px`;
            this.thoughtBubble.style.top = `${pos.y - 30}px`;
            this.thoughtBubble.style.position = 'fixed';
            applyTheme('love');
            this._lastBubbleVisible = true;
            this._lastBubbleRefreshTs = now;
            this._lastBubbleHtml = '❤️';
            return;
        }

        let html = '';
        if (this.groupId) {
            const groupColors = [
                '#fbbf24', '#60a5fa', '#34d399', '#f472b6', '#a78bfa', '#f87171', '#38bdf8', '#facc15', '#4ade80', '#c084fc'
            ];
            const color = groupColors[(this.groupId - 1) % groupColors.length] || '#bbb';
            html += `<span style="display:inline-block;min-width:22px;padding:1.5px 6px 1.5px 6px;border-radius:11px;background:${color};color:#fff;font-size:0.92em;font-weight:bold;box-shadow:0 1px 4px #0002;vertical-align:middle;letter-spacing:0.5px;line-height:1.2;">G${this.groupId}`;
            if (this.role === 'leader') {
                html += ` <span style=\"font-size:1.05em;vertical-align:middle;filter:drop-shadow(0 1px 2px #eab30888);\">👑</span>`;
            }
            html += '</span>';
        }
        let icons = [];
        if (this.state === 'dead') icons.push('💀');
        else if (this.state === 'resting') icons.push('⚡');
        else if (this.state === 'socializing') icons.push('💬');
        else if (this.state === 'moving' || this.state === 'active') icons.push('🚶');
        if (this._griefState?.remainingSeconds > 0) icons.push('😢');
        if (this._diseaseState === 'infected') icons.push('🤒');
        if (this._pregnant) icons.push('🤰');
        if (this.currentAction === 'COLLECT_FOOD' && !icons.includes('🍎')) icons.push('🍎');
        else if (this.needs && this.needs.hunger < 30 && !icons.includes('🍎')) icons.push('🍎');
        if (this.needs && this.needs.energy < 30) icons.push('💤');
        if (this.needs && this.needs.social < 30) icons.push('👥');
        if (this._nearEnemy) icons.push('💢');
        else if (!this.groupId && this.needs && this.needs.safety < 60) icons.push('😶');
        if (icons.length === 0) icons.push('🙂');

        const isSelected = typeof window !== 'undefined' && String(window.selectedCharacterId ?? '') === String(this.id);
        const routineOnly = icons.length === 1 && (icons[0] === '🙂' || icons[0] === '🚶') && !this.groupId;
        if (perfProfile.activeCount >= 28 && !perfProfile.urgent && !isSelected && routineOnly) {
            hideBubble();
            return;
        }

        html += icons.map(ic => ` <span style="font-size:0.95em;vertical-align:middle;font-family:'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif;">${ic}</span>`).join('');
        if (!html) {
            hideBubble();
            return;
        }

        const themeKey = this._nearEnemy
            ? 'danger'
            : (!this.groupId && this.needs && this.needs.safety < 60)
                ? 'isolated'
                : 'normal';
        const canReuse = perfProfile.bubbleMinIntervalMs > 0
            && this._lastBubbleVisible
            && this._lastBubbleHtml === html
            && this._lastBubbleTheme === themeKey
            && (now - this._lastBubbleRefreshTs) < perfProfile.bubbleMinIntervalMs;
        if (canReuse) return;

        if (!Character._cachedGameCanvas) Character._cachedGameCanvas = document.getElementById('gameCanvas');
        const screenPos = toScreenPosition(this.iconAnchor, camera, Character._cachedGameCanvas);
        if (!screenPos) {
            hideBubble();
            return;
        }
        if (this._lastBubbleHtml !== html) this.thoughtBubble.innerHTML = html;
        this.thoughtBubble.setAttribute('data-show', 'true');
        this.thoughtBubble.style.left = `${screenPos.x}px`;
        this.thoughtBubble.style.top = `${screenPos.y - 30}px`;
        this.thoughtBubble.style.position = 'fixed';
        this.thoughtBubble.style.display = 'inline-flex';
        applyTheme(themeKey);
        this._lastBubbleVisible = true;
        this._lastBubbleRefreshTs = now;
        this._lastBubbleHtml = html;
    }

    reproduceWith(partner) {
        // Prevent children from reproducing
        if (this.isChild || (partner && partner.isChild)) {
            this.log('Attempted reproduction blocked because one partner is a child', {self: this.id, partner: partner && partner.id});
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] reproduction blocked: ${this.id} or ${partner && partner.id} is a child`); } catch(e){} }
            return;
        }

        const readinessCtx = this.getReproductionReadiness(partner);
        const _reproThreshold = (typeof window !== 'undefined' && window.reproductionReadinessThreshold !== undefined) ? Number(window.reproductionReadinessThreshold) : 0.52;
        const hazardGateOpen = readinessCtx.readiness >= _reproThreshold
            || (readinessCtx.pairBond >= 0.58 && readinessCtx.reproductionHazard >= 0.16)
            || (readinessCtx.affinity >= 82 && readinessCtx.relationshipStability >= 0.45);
        if (!hazardGateOpen) {
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] ${this.id} reproduction blocked by district pressure (pressure=${readinessCtx.socialPressure.toFixed(2)} readiness=${readinessCtx.readiness.toFixed(2)} hazard=${(readinessCtx.reproductionHazard || 0).toFixed(2)})`); } catch(e){} }
            return;
        }

        const myFertility = this.getAgingProfile ? this.getAgingProfile().fertilityMul : 1.0;
        const partnerFertility = (partner && partner.getAgingProfile) ? partner.getAgingProfile().fertilityMul : 1.0;
        const fertilityChance = Math.max(0, Math.min(1, myFertility * partnerFertility));
        if (Math.random() > fertilityChance) {
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] reproduction skipped due to age-related fertility decline (chance=${fertilityChance.toFixed(2)})`); } catch(e){} }
            return;
        }

        // Create child with mixed color and inherited personality
        this.log('Reproducing with', partner.id);
        // reproduction cooldown per parent to avoid rapid repeated births
        const cooldownSec = (typeof window !== 'undefined' && window.reproductionCooldownSeconds !== undefined) ? window.reproductionCooldownSeconds : 10;
        // Use simulated time (seconds) so CLI fast-forward and browser stay consistent.
        const _reproSimSec = () => (typeof window !== 'undefined' && window._simTick !== undefined) ? window._simTick * 0.25 : Date.now() / 1000;
        if (this._lastReproductionTime && (_reproSimSec() - this._lastReproductionTime) < cooldownSec) {
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] ${this.id} reproduction aborted: cooldown active (${Math.round(cooldownSec - (_reproSimSec()-this._lastReproductionTime))}s left)`); } catch(e){} }
            return;
        }
        if (partner && partner._lastReproductionTime && (_reproSimSec() - partner._lastReproductionTime) < cooldownSec) {
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] ${this.id} reproduction aborted: partner ${partner.id} cooldown active`); } catch(e){} }
            return;
        }
        // Mix colors
        const c1 = this.bodyMaterial.color;
        const c2 = partner.bodyMaterial.color;
        const childColor = {
            r: (c1.r + c2.r) / 2,
            g: (c1.g + c2.g) / 2,
            b: (c1.b + c2.b) / 2
        };
        // Mix personality — inherit average of parents + small noise; 5% chance of larger mutation per trait
        const _blendTrait = (a, b) => {
            const base = (a + b) / 2 + (Math.random() - 0.5) * 0.12;
            const mutRate = (typeof window !== 'undefined' && window.mutationRate !== undefined) ? window.mutationRate : 0.05;
            const mutated = Math.random() < mutRate ? base + (Math.random() - 0.5) * 0.5 : base;
            return Math.max(0.3, Math.min(1.7, mutated));
        };
        const p = this.personality, q = partner.personality;
        const childGenes = {
            bravery:         _blendTrait(p.bravery,         q.bravery),
            diligence:       _blendTrait(p.diligence,       q.diligence),
            sociality:       _blendTrait(p.sociality        ?? 1.0, q.sociality        ?? 1.0),
            curiosity:       _blendTrait(p.curiosity        ?? 1.0, q.curiosity        ?? 1.0),
            resourcefulness: _blendTrait(p.resourcefulness  ?? 1.0, q.resourcefulness  ?? 1.0),
            resilience:      _blendTrait(p.resilience       ?? 1.0, q.resilience       ?? 1.0),
        };
        // Find spawn position near parents (prefer free adjacent spot)
        // Pregnancy: defer actual birth by 30-60 simulated seconds.
        // Store genes and partner id; spawnCharacter is called when the timer expires.
        if (this._pregnant) {
            if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] ${this.id} reproduction blocked: already pregnant`); } catch(e){} }
            return;
        }
        const pregnancyDurationMinSeconds = (typeof window !== 'undefined' && window.pregnancyDurationMinSeconds !== undefined) ? Number(window.pregnancyDurationMinSeconds) : 30;
        const pregnancyDurationRangeSeconds = (typeof window !== 'undefined' && window.pregnancyDurationRangeSeconds !== undefined) ? Number(window.pregnancyDurationRangeSeconds) : 30;
        this._pregnant = true;
        this._pregnancyTimer = pregnancyDurationMinSeconds + Math.random() * pregnancyDurationRangeSeconds;
        this._pendingBabyGenes = { childColor, childGenes, partnerId: partner ? partner.id : null };
        this._lastReproductionTime = _reproSimSec();
        if (partner) partner._lastReproductionTime = _reproSimSec();
        if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[REPRO] ${this.id} pregnancy started (${Math.round(this._pregnancyTimer)}s), partner=${partner?.id}`); } catch(e){} }
        return; // birth happens in update loop
    }

    // Called from update loop when _pregnancyTimer expires; performs the actual birth.
    _giveBirth() {
        const { childColor, childGenes, partnerId } = this._pendingBabyGenes || {};
        this._pregnant = false;
        this._pregnancyTimer = 0;
        this._pendingBabyGenes = null;

        const _allChars = (typeof window !== 'undefined' && window.characters)
            ? window.characters : (typeof characters !== 'undefined' ? characters : []);
        const partner = partnerId ? _allChars.find(c => c && c.id === partnerId && c.state !== 'dead') : null;

        // Compute spawn position at birth (parent has likely moved since conception)
        let spawnPos = null;
        const trySpots = [this.gridPos, partner?.gridPos].filter(Boolean);
        for (const base of trySpots) {
            const spot = this.findAdjacentSpot ? this.findAdjacentSpot(base) : null;
            if (spot) { spawnPos = spot; break; }
        }
        if (!spawnPos) spawnPos = { ...this.gridPos };

    if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[BIRTH] ${this.id} giving birth at`, spawnPos, 'genes=', childGenes); } catch(e){} }
    const child = spawnCharacter(spawnPos, childGenes);
        // Set child color and initial needs after spawn
        if (child && child.bodyMaterial && child.bodyMaterial.color) {
            child.bodyMaterial.color.setRGB(childColor.r, childColor.g, childColor.b);
            child.needs = {
                hunger: 80 + Math.random()*10,
                energy: 80 + Math.random()*10,
                safety: 100,
                social: 80 + Math.random()*10
            };
            child.updateColorFromPersonality && child.updateColorFromPersonality();
            child.updateWorldPosFromGrid && child.updateWorldPosFromGrid();
            // --- 子供カウント ---
            if (Array.isArray(this.children)) this.children.push(child.id);
            if (Array.isArray(partner.children)) partner.children.push(child.id);
            if (typeof this.childCount === 'number') this.childCount++;
            if (typeof partner.childCount === 'number') partner.childCount++;
            // --- Mark as child and apply lightweight visual/behavior tweaks ---
            try {
                child.isChild = true;
                // record parent references for follow behavior
                child.parentIds = [this.id, partner.id];
                // generation counter: max of parents + 1
                child.generation = Math.max(this.generation || 0, partner?.generation || 0) + 1;
                // E1 vertical cultural transmission: child inherits a noisy fraction
                // of parents' adaptiveTendencies alongside genetic personality traits.
                const _inhRaw = (typeof window !== 'undefined' && window.habitInheritanceWeight !== undefined)
                    ? Number(window.habitInheritanceWeight) : 0.35;
                const _inhW = Number.isFinite(_inhRaw) ? Math.max(0, Math.min(1, _inhRaw)) : 0.35;
                if (_inhW > 0 && child.adaptiveTendencies) {
                    const _a = this.adaptiveTendencies || { forage: 0, rest: 0, social: 0, explore: 0 };
                    const _b = partner?.adaptiveTendencies || null;
                    const _clampH = (v) => Math.max(-1, Math.min(1, v));
                    for (const _k of ['forage', 'rest', 'social', 'explore']) {
                        const _parentVal = _b ? (((_a[_k] || 0) + (_b[_k] || 0)) * 0.5) : (_a[_k] || 0);
                        const _noise = (Math.random() - 0.5) * 0.08;
                        child.adaptiveTendencies[_k] = _clampH(_parentVal * _inhW + _noise);
                    }
                }
                // --- Kinship affinity: seed relationships from birth ---
                try {
                    const _kinshipBonus = (typeof window !== 'undefined' && window.kinshipAffinityBonus !== undefined) ? Number(window.kinshipAffinityBonus) : 40;
                    const _maxAff = (typeof window !== 'undefined' && window.maxAffinity !== undefined) ? Number(window.maxAffinity) : 100;
                    const _kclamp = (v) => Math.min(_maxAff, Math.max(0, v));
                    // Parent <-> Child (bidirectional)
                    child.relationships.set(this.id, _kclamp(_kinshipBonus));
                    child.relationships.set(partner.id, _kclamp(_kinshipBonus));
                    this.relationships.set(child.id, _kclamp(Math.max(this.relationships.get(child.id) || 0, _kinshipBonus)));
                    partner.relationships.set(child.id, _kclamp(Math.max(partner.relationships.get(child.id) || 0, _kinshipBonus)));
                    child.noteMutualContact?.(this);
                    child.noteMutualContact?.(partner);
                    // Seed social anchor: child and parents seek each other preferentially
                    child._socialAnchorId = this.id;
                    this._socialAnchorId = child.id;
                    if (!partner._socialAnchorId) partner._socialAnchorId = child.id;
                    // Sibling <-> Child (existing children of either parent)
                    const _sibBonus = _kclamp(Math.round(_kinshipBonus * 0.75));
                    const _kchars = (typeof window !== 'undefined' && window.characters) ? window.characters : (typeof characters !== 'undefined' ? characters : []);
                    const _sibIds = new Set([
                        ...(Array.isArray(this.children) ? this.children : []),
                        ...(Array.isArray(partner.children) ? partner.children : [])
                    ].filter(sid => sid !== child.id));
                    for (const sid of _sibIds) {
                        const sib = _kchars.find(c => c && c.id === sid);
                        if (sib && sib.relationships) {
                            sib.relationships.set(child.id, _kclamp(Math.max(sib.relationships.get(child.id) || 0, _sibBonus)));
                            child.relationships.set(sid, _kclamp(Math.max(child.relationships.get(sid) || 0, _sibBonus)));
                            // Anchor siblings to each other if not yet anchored
                            if (!sib._socialAnchorId) sib._socialAnchorId = child.id;
                        }
                    }
                    // Community intro: seed a small base affinity with all other living characters
                    const _introBonus = _kclamp(Math.round(_kinshipBonus * 0.60));
                    for (const other of _kchars) {
                        if (!other || other.id === child.id || other.id === this.id || (partner && other.id === partner.id) || _sibIds.has(other.id)) continue;
                        if (!other.relationships) continue;
                        const _existing = child.relationships.get(other.id) || 0;
                        if (_existing < _introBonus) {
                            child.relationships.set(other.id, _introBonus);
                            const _otherExisting = other.relationships.get(child.id) || 0;
                            if (_otherExisting < _introBonus) other.relationships.set(child.id, _introBonus);
                        }
                    }
                } catch (_ke) { /* kinship affinity setup error — non-fatal */ }
                // household continuity: child inherits the nearest known home context and stays a worker role-wise
                child.homePosition = this.homePosition || (partner && partner.homePosition) || child.homePosition || null;
                child.provisionalHome = this.provisionalHome || (partner && partner.provisionalHome) || child.provisionalHome || child.homePosition || null;
                child.role = 'worker';
                // optional age fields for growth system
                child.age = 0;
                child.maturityAge = (typeof window !== 'undefined' && window.childMaturitySeconds !== undefined) ? window.childMaturitySeconds : 60;
                // store pre-child movement speed so we can restore on maturity
                if (typeof child.movementSpeed === 'number') child._preChildMovementSpeed = child.movementSpeed;
                // shrink overall mesh and main body/head to look like a child
                if (child.mesh && child.mesh.scale) child.mesh.scale.set(0.72, 0.72, 0.72);
                if (child.body && child.body.scale) child.body.scale.set(0.72, 0.72, 0.72);
                if (child.head && child.head.scale) child.head.scale.set(0.72, 0.72, 0.72);
                // smaller shadow
                if (child.shadowMesh && child.shadowMesh.scale) child.shadowMesh.scale.multiplyScalar(0.75);
                // slightly slower movement/less bob for child feel
                if (typeof child.movementSpeed === 'number') child.movementSpeed *= 0.88;
                if (child._stepAmp) child._stepAmp *= 0.6;
                // Recompute support groups only after kinship, home, and anchors have been seeded.
                if (typeof window !== 'undefined' && window.characters) {
                    Character.detectGroupsAndElectLeaders(window.characters);
                } else if (typeof characters !== 'undefined') {
                    Character.detectGroupsAndElectLeaders(characters);
                }
                if (typeof window !== 'undefined' && typeof window.recordPopulationBirth === 'function') {
                    window.recordPopulationBirth({
                        childId: child.id,
                        generation: Number(child.generation || 0),
                        parentIds: [this.id, partner ? partner.id : null].filter(Boolean)
                    });
                }
                // Birth visual effect — CSS animation, zero per-frame cost
                try {
                    const _bsp = this.getScreenPosition ? this.getScreenPosition() : null;
                    if (_bsp) spawnScreenEffect(_bsp.x, _bsp.y, 'birth');
                } catch (_) {}
                if (typeof window !== 'undefined' && window.simTestMode && window.__simTelemetry && typeof window.__simTelemetry.addEvent === 'function') {
                    window.__simTelemetry.addEvent({
                        t: Date.now(),
                        kind: 'birth',
                        childId: child.id,
                        generation: Number(child.generation || 0),
                        parents: [this.id, partner ? partner.id : null].filter(Boolean),
                        pos: { x: child.gridPos.x, y: child.gridPos.y, z: child.gridPos.z }
                    });
                }
                if (typeof window !== 'undefined' && window.DEBUG_MODE) { try { console.log(`[BIRTH] ${this.id} gave birth to child ${child.id} at ${JSON.stringify(spawnPos)}`); } catch(e){} }
            } catch (e) { /* ignore visual tweak errors */ }
        }
        // Parental investment: mother stays near the newborn
        this._parentalTimer = (typeof window !== 'undefined' && window.parentalInvestmentSeconds !== undefined) ? Number(window.parentalInvestmentSeconds) : 20;
        this._lastChildId = child ? child.id : null;
    }

    decideNextAction(isNight) {
        const hungerEmergency = (typeof window !== 'undefined' && window.hungerEmergencyThreshold !== undefined) ? Number(window.hungerEmergencyThreshold) : 5;
        const energyEmergency = (typeof window !== 'undefined' && window.energyEmergencyThreshold !== undefined) ? Number(window.energyEmergencyThreshold) : 20;

        // Post-meal home drift: after eating (when not in danger), walk back toward home
        // before the next decision cycle. Gives the impression of "eating at home" rather
        // than grazing at the food block and immediately doing something else.
        if (this._postMealHomeReturn && this.homePosition) {
            this._postMealHomeReturn = false;
            const homeDist = Math.abs(this.gridPos.x - this.homePosition.x)
                + Math.abs(this.gridPos.y - this.homePosition.y)
                + Math.abs(this.gridPos.z - this.homePosition.z);
            if (homeDist > 4) {
                const waypoint = this.pickLocalWaypointToward(this.homePosition) || this.homePosition;
                this.setNextAction('WANDER', null, waypoint);
                return;
            }
        }

        // Child-specific behavior: simpler decision-making and no adult tasks
        if (this.isChild) {
            // If parents exist, attempt to stay near them or follow briefly.
            // Use O(1) aliveById lookup instead of O(N) chars.find().
            if (this.parentIds && this.parentIds.length > 0) {
                const liveRuntime = Character.getLiveCharacterRuntime(null);
                let nearestParent = null;
                let pdist = 1e9;
                for (const pid of this.parentIds) {
                    const p = liveRuntime.aliveById.get(pid);
                    if (p) {
                        const d = Math.abs(this.gridPos.x - p.gridPos.x) + Math.abs(this.gridPos.y - p.gridPos.y) + Math.abs(this.gridPos.z - p.gridPos.z);
                        if (d < pdist) { pdist = d; nearestParent = p; }
                    }
                }
                if (nearestParent) {
                    if (pdist > 5) {
                        // move closer to parent — follow distance widened (3→5) so children
                        // trail parents across the village rather than hugging them
                        const waypoint = this.pickLocalWaypointToward(nearestParent.gridPos) || nearestParent.gridPos;
                        this.setNextAction('MOVE', nearestParent, waypoint);
                        return;
                    } else if (Math.random() < 0.4) {
                        // sometimes play or wander nearby
                        this.setNextAction('WANDER');
                        return;
                    } else {
                        this.setNextAction('REST');
                        return;
                    }
                }
            }
            // No parents or can't find them: idle/wander/play
            if (Math.random() < 0.5) { this.setNextAction('WANDER'); return; }
            this.setNextAction('REST');
            return;
        }
        // === IMPORTANT ACTION PROTECTION ===
        // Don't interrupt important actions that were just set
        if (this.action && ['BUILD_HOME', 'CHOP_WOOD', 'DESTROY_BLOCK'].includes(this.action.type)) {
            if (!this._lastActionTime || (Date.now() - this._lastActionTime) < 1000) {
                this.log(`⚡ Protecting important action: ${this.action.type} (recently set)`);
                return;
            }
        }

        // === EMERGENCY SURVIVAL ONLY (Life or Death) ===

        // Critical hunger: immediate food collection or die
        if (this.needs.hunger <= hungerEmergency) {
            this.log('🚨 EMERGENCY: Critical hunger, forcing immediate food collection');
            const food = this.findClosestFood();
            if (food) {
                const adjacentSpot = this.findAdjacentSpot && this.findAdjacentSpot(food);
                if (adjacentSpot) {
                    this.setNextAction('COLLECT_FOOD', food, adjacentSpot);
                    return;
                }
            }
            this.setNextAction('WANDER'); // Search for food
            return;
        }

        // Critical energy: immediate rest or collapse
        if (this.needs.energy <= energyEmergency) {
            this.log('🚨 EMERGENCY: Critical energy, forcing immediate rest');
            this.setNextAction('REST');
            return;
        }

        const preferredSupport = this.getPreferredSupportTarget ? this.getPreferredSupportTarget(5) : null;
        const moderateEnergy = this.needs.energy <= Math.min(55, energyEmergency + 14);
        const moderateSafety = this.needs.safety <= 58;
        const moderateSocial = this.needs.social <= 68;
        if (this.homePosition && (moderateEnergy || (isNight && moderateSafety))) {
            this.setNextAction('REST');
            return;
        }
        if (preferredSupport?.char && (moderateSafety || moderateSocial || (isNight && !this.groupId))) {
            this.setNextAction('SOCIALIZE', preferredSupport.char, preferredSupport.targetPos || preferredSupport.char.gridPos);
            return;
        }

        // Emergency: If completely stuck without home and no wood, try basic wood collection (respecting UI priority)
        // より厳しい条件: 空腹度が50以下かつ5回以上WANDERした場合のみ
        if (!this.homePosition && !this.inventory.includes('WOOD_LOG') && this.needs.hunger <= 50) {
            // カウンターがなければ初期化
            if (!this._wanderCount) this._wanderCount = 0;
            if (this.action && this.action.type === 'WANDER') {
                this._wanderCount++;
            }

            // 5回以上WANDERしてもまだ家がない場合のみ緊急処理
            if (this._wanderCount >= 5) {
                // Home building priority controls emergency wood collection probability.
                const buildPriority = (typeof window !== 'undefined' && window.homeBuildingPriority !== undefined) ? Number(window.homeBuildingPriority) : 80;
                const shouldCollectWood = Math.random() * 100 < (buildPriority * 0.5); // Keep conservative half-chance behavior.

                const wood = this.findClosestWood();
                if (wood && !this._lastWoodAttempt && shouldCollectWood) {
                    this.log(`🚨 EMERGENCY: No home, no wood, low hunger - attempting basic collection (priority: ${buildPriority * 0.5}%)`);
                    this._lastWoodAttempt = Date.now();
                    this._wanderCount = 0; // リセット
                    this.setNextAction('CHOP_WOOD', wood, wood);
                    return;
                } else if (wood && !shouldCollectWood) {
                    this.log(`🚨 EMERGENCY: No home, no wood - but home building priority too low (${buildPriority * 0.5}%)`);
                }
            }

            // Clear emergency flag after 15 seconds (10→15秒に延長)
            if (this._lastWoodAttempt && Date.now() - this._lastWoodAttempt > 15000) {
                this._lastWoodAttempt = null;
                this._wanderCount = 0;
            }
        } else if (this.homePosition || this.inventory.includes('WOOD_LOG')) {
            // 家があるか木材を持っている場合はカウンターリセット
            this._wanderCount = 0;
        }

        // === DELEGATE TO AI SYSTEMS ===
        if (typeof window !== 'undefined' && window.aiMode === 'utility') {
            decideNextAction_utility(this, isNight);
        } else {
            decideNextAction_rulebase(this, isNight);
        }

        // Fallback safety
        if (!this.action || this.action === null) {
            // Avoid immediately falling back to WANDER repeatedly (causes trembling)
            const now = Date.now();
            const fallbackBackoffMs = 1500;
            if (!this._lastFallbackTime || (now - this._lastFallbackTime) > fallbackBackoffMs) {
                // Prefer collecting nearby food first, then chopping wood, before defaulting to WANDER
                const food = this.findClosestFood ? this.findClosestFood() : null;
                if (food) {
                    const adjacentSpot = this.findAdjacentSpot && this.findAdjacentSpot(food);
                    if (adjacentSpot) {
                        this.log('Fallback: found nearby food, switching to COLLECT_FOOD');
                        this.setNextAction('COLLECT_FOOD', food, adjacentSpot);
                        this._lastFallbackTime = now;
                        return;
                    }
                }

                const wood = this.findClosestWood ? this.findClosestWood() : null;
                if (wood) {
                    this.log('Fallback: found nearby wood, switching to CHOP_WOOD');
                    this.setNextAction('CHOP_WOOD', wood, wood);
                    this._lastFallbackTime = now;
                } else {
                    const fallbackSupport = this.getPreferredSupportTarget ? this.getPreferredSupportTarget(5) : null;
                    if (this.homePosition && (this.needs.energy < 60 || (isNight && this.needs.safety < 65))) {
                        this.log('Fallback: returning home to stabilize');
                        this.setNextAction('REST');
                    } else if (fallbackSupport?.char) {
                        this.log('Fallback: regrouping with nearby support tie');
                        this.setNextAction('SOCIALIZE', fallbackSupport.char, fallbackSupport.targetPos || fallbackSupport.char.gridPos);
                    } else {
                        this.log('⚠️ No action chosen by AI, falling back to WANDER');
                        this.setNextAction('WANDER');
                    }
                    this._lastFallbackTime = now;
                }
            } else {
                // small idle cooldown to prevent tight loop
                this.actionCooldown = Math.max(this.actionCooldown, 0.6 + Math.random() * 0.6);
            }
        }
    }

    updateColorFromPersonality() {
        getActiveSkin()?.applyColors(this);
    }

    updateWorldPosFromGrid() {
        Character.invalidateRuntimeCache();
        // ブロックとキャラクターの座標系を一致させる
        // ブロックは (x+0.5, y+0.5, z+0.5) に配置されているため、
        // キャラクターも同じ基準で配置する
        this.mesh.position.set(this.gridPos.x + 0.5, this.gridPos.y, this.gridPos.z + 0.5);
    }

    log(message, ...args) {
        let debug = false;
        try {
            if (typeof window !== 'undefined' && typeof window.getDEBUG_MODE === 'function') {
                debug = window.getDEBUG_MODE();
            } else if (typeof getDEBUG_MODE === 'function') {
                debug = getDEBUG_MODE();
            } else if (typeof window !== 'undefined' && typeof window.DEBUG_MODE !== 'undefined') {
                debug = window.DEBUG_MODE;
            } else if (typeof DEBUG_MODE !== 'undefined') {
                debug = DEBUG_MODE;
            }
        } catch (e) { debug = false; }
        if (debug) {
            const color = (this.bodyMaterial && this.bodyMaterial.color)
                ? `#${this.bodyMaterial.color.getHexString()}`
                : '#888';
            console.log(`%c[Char ${this.id}]`, `color: ${color}`, message, ...args);
        }
    }

    // 落下先や掘削先が安全か判定する
    isSafeToFallOrDig(x, y, z) {
        // y座標が範囲外ならNG
        if (y < 0 || y > maxHeight) return false;

        // Ground level (y=0) is always safe as it's the bedrock level
        if (y === 0) return true;

        // 落下先の下にブロックがあるか
        let belowY = y - 1;
        while (belowY >= 0 && !worldData.has(`${x},${belowY},${z}`)) {
            belowY--;
        }
        // 地面がなければNG (but allow if we reach bedrock level)
        if (belowY < 0 && y > 0) return false;

        // 落下距離が大きすぎる場合はNG（例: 3段以上の落下禁止）
        if (y - belowY > 3) return false;

        // 落下先に他キャラがいないか
        if (this.isOccupiedByOther(x, y, z)) return false;
        return true;
    }

    // --- 汎用スタック判定（改良版：パフォーマンス最適化付き）---
    isStuck() {
        // 空中スタックは常に即時チェック（キャッシュをバイパス）
        if (!worldData.has(`${this.gridPos.x},${this.gridPos.y-1},${this.gridPos.z}`)) {
            this._lastStuckInfo = { type: 'air', pos: { ...this.gridPos } };
            return this._lastStuckInfo;
        }

        // キャラが地面にいる場合、古い'air'キャッシュをクリアする
        if (this._lastStuckInfo && this._lastStuckInfo.type === 'air') {
            this._lastStuckInfo = null;
        }

        // キャッシュで頻繁なチェックを避ける
        if (!this._stuckCheckTimer) this._stuckCheckTimer = 0;
        if (this._stuckCheckTimer < 0.5) return this._lastStuckInfo;
        this._stuckCheckTimer = 0;
        // 移動スタック: 同じ位置に長時間いる場合
        if (!this._positionHistory) this._positionHistory = [];
        const currentPosKey = `${this.gridPos.x},${this.gridPos.y},${this.gridPos.z}`;
        this._positionHistory.push(currentPosKey);
        if (this._positionHistory.length > 10) this._positionHistory.shift();

        if (this._positionHistory.length >= 8) {
            const uniquePositions = new Set(this._positionHistory);
            if (uniquePositions.size <= 2) {
                this._lastStuckInfo = { type: 'movement', pos: { ...this.gridPos } };
                return this._lastStuckInfo;
            }
        }

        // 角スタック: 斜め方向に進めない場合（改良版）
        let openSpaces = 0;
        let diagonalBlocked = 0;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                const x = this.gridPos.x + dx, y = this.gridPos.y, z = this.gridPos.z + dz;
                const key = `${x},${y},${z}`;
                if (!worldData.has(key) && !this.isOccupiedByOther(x, y, z)) {
                    openSpaces++;
                } else if (Math.abs(dx) + Math.abs(dz) === 2) { // 斜め方向
                    diagonalBlocked++;
                }
            }
        }

        if (openSpaces <= 2 && diagonalBlocked >= 2) {
            this._lastStuckInfo = { type: 'corner', pos: { ...this.gridPos }, openSpaces };
            return this._lastStuckInfo;
        }
        // 完全囲い込み（垂直方向も考慮した改良版）
        let surrounded = true;
        let breakable = null;
        let escapeRoutes = [];

        // 水平方向チェック
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                const x = this.gridPos.x + dx, y = this.gridPos.y, z = this.gridPos.z + dz;
                const key = `${x},${y},${z}`;
                const blockId = worldData.get(key);
                if (blockId === undefined || blockId === null || blockId === BLOCK_TYPES.AIR.id) {
                    surrounded = false;
                    escapeRoutes.push({x, y, z, type: 'horizontal'});
                } else if (!this.isOccupiedByOther(x, y, z)) {
                    const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
                    if (blockType && blockType.diggable && blockId !== BLOCK_TYPES.BED?.id) {
                        if (!breakable) breakable = {x, y, z, priority: blockType.name === 'Dirt' ? 1 : 2};
                    }
                }
            }
        }

        // 垂直方向の脱出ルートもチェック
        const upKey = `${this.gridPos.x},${this.gridPos.y+1},${this.gridPos.z}`;
        const downKey = `${this.gridPos.x},${this.gridPos.y-1},${this.gridPos.z}`;
        if (!worldData.has(upKey)) {
            escapeRoutes.push({x: this.gridPos.x, y: this.gridPos.y+1, z: this.gridPos.z, type: 'up'});
            surrounded = false;
        }
        if (this.canDigDown() && this.isSafeToFallOrDig(this.gridPos.x, this.gridPos.y-2, this.gridPos.z)) {
            escapeRoutes.push({x: this.gridPos.x, y: this.gridPos.y-2, z: this.gridPos.z, type: 'down'});
            surrounded = false;
        }

        if (surrounded && breakable) {
            this._lastStuckInfo = {
                type: 'enclosure',
                pos: { ...this.gridPos },
                breakable,
                escapeRoutes: escapeRoutes.length
            };
            return this._lastStuckInfo;
        }

        this._lastStuckInfo = null;
        return null;
    }

    // --- 汎用スタック救助（改良版：段階的救助）---
    rescueStuck(stuckInfo, deltaTime) {
        // スタックチェックタイマーを更新
        if (this._stuckCheckTimer !== undefined) {
            this._stuckCheckTimer += deltaTime;
        }

        if (!stuckInfo) {
            // スタックしていない場合は救助カウンターをリセット
            this._airTime = 0;
            this._cornerStuckTimer = 0;
            this._movementStuckTimer = 0;
            return;
        }

        // 空中スタック救助（既存＋改良）
        if (stuckInfo.type === 'air') {
            this._airTime = (this._airTime || 0) + deltaTime;
            if (this._airTime > 0.3) { // 即時救助
                let fallY = this.gridPos.y - 1;
                while (fallY > 0 && !worldData.has(`${this.gridPos.x},${fallY-1},${this.gridPos.z}`)) {
                    fallY--;
                }
                if (fallY >= 0 && this.isSafeToFallOrDig(this.gridPos.x, fallY, this.gridPos.z)) {
                    this.gridPos.y = fallY;
                    this.updateWorldPosFromGrid();
                    this._airTime = 0;
                    this.log('Rescued from air: forced drop to ground', {y: fallY});
                }
            }
            return;
        }

        // 移動スタック救助（新規）
        if (stuckInfo.type === 'movement') {
            this._movementStuckTimer = (this._movementStuckTimer || 0) + deltaTime;
            if (this._movementStuckTimer > 2.0) {
                // 強制的にランダムな方向に移動を試す
                const directions = [
                    {dx:1, dy:0, dz:0}, {dx:-1, dy:0, dz:0},
                    {dx:0, dy:0, dz:1}, {dx:0, dy:0, dz:-1}
                ];

                for (const dir of directions) {
                    const x = this.gridPos.x + dir.dx;
                    const y = this.gridPos.y + dir.dy;
                    const z = this.gridPos.z + dir.dz;
                    const key = `${x},${y},${z}`;

                    if (!worldData.has(key) && !this.isOccupiedByOther(x, y, z) && y >= 0) {
                        // 足場チェック
                        const below = `${x},${y-1},${z}`;
                        if (worldData.has(below) || y === 0) {
                            this.gridPos.x = x;
                            this.gridPos.y = y;
                            this.gridPos.z = z;
                this.updateWorldPosFromGrid();
                            this._movementStuckTimer = 0;
                            this._positionHistory = []; // 履歴をクリア
                            this.log('Rescued from movement stuck: teleported to', {x, y, z});
                            return;
                        }
                    }
                }
            }
            return;
        }
        // 角スタック救助（改良版：優先順位付き）
        if (stuckInfo.type === 'corner') {
            this._cornerStuckTimer = (this._cornerStuckTimer || 0) + deltaTime;

            // 段階1: 1秒待機後、最適な脱出ルートを探す
            if (this._cornerStuckTimer > 1.0) {
                const escapeOptions = [];

                // 水平方向の脱出オプション + 段差越え（隣ブロックの天面に乗る）
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        if (dx === 0 && dz === 0) continue;
                        const x = this.gridPos.x + dx;
                        const z = this.gridPos.z + dz;
                        const y = this.gridPos.y;
                        const key = `${x},${y},${z}`;

                        if (!worldData.has(key) && !this.isOccupiedByOther(x, y, z)) {
                            // 足場チェック
                            const below = `${x},${y-1},${z}`;
                            if (worldData.has(below)) {
                                escapeOptions.push({
                                    x, y, z,
                                    priority: (Math.abs(dx) + Math.abs(dz) === 1) ? 1 : 2, // 直進方向を優先
                                    type: 'move'
                                });
                            }
                        } else if (worldData.has(key) && !this.isOccupiedByOther(x, y + 1, z)) {
                            // 隣が壁（ブロックあり）だが天面(y+1)が空いている → 段差越えオプション
                            const above1 = `${x},${y+1},${z}`;
                            const above2 = `${x},${y+2},${z}`;
                            if (!worldData.has(above1) && !worldData.has(above2)) {
                                escapeOptions.push({
                                    x, y: y + 1, z,
                                    priority: (Math.abs(dx) + Math.abs(dz) === 1) ? 1 : 2,
                                    type: 'stepup'
                                });
                            }
                        }
                    }
                }

                // 最優先オプションで脱出（水平移動のみ、上への無根拠ジャンプは除外）
                if (escapeOptions.length > 0) {
                    escapeOptions.sort((a, b) => a.priority - b.priority);
                    const escape = escapeOptions[0];

                    this.gridPos.x = escape.x;
                    this.gridPos.y = escape.y;
                    this.gridPos.z = escape.z;
            this.updateWorldPosFromGrid();
                    this._cornerStuckTimer = 0;
                    this.log(`Rescued from corner via ${escape.type}:`, {x: escape.x, y: escape.y, z: escape.z});
                    return;
                }
            }

            // 段階2: 2.5秒後、ブロックを破壊して脱出
            if (this._cornerStuckTimer > 2.5) {
                const breakableBlocks = [];

                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        if (dx === 0 && dz === 0) continue;
                        const x = this.gridPos.x + dx;
                        const z = this.gridPos.z + dz;
                        const y = this.gridPos.y;
                        const key = `${x},${y},${z}`;
                        const blockId = worldData.get(key);

                        if (blockId && blockId !== BLOCK_TYPES.BED?.id) {
                            const blockType = Object.values(BLOCK_TYPES).find(t => t.id === blockId);
                            if (blockType && blockType.diggable) {
                                breakableBlocks.push({
                                    x, y, z,
                                    priority: blockType.name === 'Dirt' ? 1 : 2,
                                    distance: Math.abs(dx) + Math.abs(dz)
                                });
                            }
                        }
                    }
                }

                if (breakableBlocks.length > 0) {
                    // 優先度と距離でソート
                    breakableBlocks.sort((a, b) => a.priority - b.priority || a.distance - b.distance);
                    const toBreak = breakableBlocks[0];

                    // Reservation-based removal
                    this._digAnimTimer = 0.5;
                    this._digAnimTarget = { x: toBreak.x, y: toBreak.y, z: toBreak.z };
                    this.reserveAndRemoveBlock(toBreak.x, toBreak.y, toBreak.z);
                    this._cornerStuckTimer = 0;
                    this.log('Rescued from corner: removed block (reserved)', toBreak);
                }
            }
            return;
        }
        // 完全囲い込み救助（改良版：緊急テレポート機能付き）
        if (stuckInfo.type === 'enclosure') {
            this._enclosureTimer = (this._enclosureTimer || 0) + deltaTime;

            // 段階1: 最適なブロックを破壊
            if (this._enclosureTimer > 1.5 && stuckInfo.breakable) {
                // Reservation-based removal to avoid races
                this._digAnimTimer = 0.5;
                this._digAnimTarget = { x: stuckInfo.breakable.x, y: stuckInfo.breakable.y, z: stuckInfo.breakable.z };
                this.reserveAndRemoveBlock(stuckInfo.breakable.x, stuckInfo.breakable.y, stuckInfo.breakable.z);
                this._enclosureTimer = 0;
                this.log('Rescued from enclosure: removed priority block (reserved)', stuckInfo.breakable);
                return;
            }

            // 段階2: 緊急テレポート（最後の手段）
            if (this._enclosureTimer > 5.0) {
                // 安全な場所を探してテレポート
                const safeSpots = [];
                const searchRadius = 5;

                for (let dx = -searchRadius; dx <= searchRadius; dx++) {
                    for (let dz = -searchRadius; dz <= searchRadius; dz++) {
                        for (let dy = -2; dy <= 2; dy++) {
                            const x = this.gridPos.x + dx;
                            const y = this.gridPos.y + dy;
                            const z = this.gridPos.z + dz;

                            if (y < 0) continue;

                            const key = `${x},${y},${z}`;
                            const below = `${x},${y-1},${z}`;

                            // 空きスペースで足場があり、他キャラがいない
                            if (!worldData.has(key) && worldData.has(below) && !this.isOccupiedByOther(x, y, z)) {
                                const distance = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
                                safeSpots.push({x, y, z, distance});
                            }
                        }
                    }
                }

                if (safeSpots.length > 0) {
                    // 最も近い安全な場所にテレポート
                    safeSpots.sort((a, b) => a.distance - b.distance);
                    const safe = safeSpots[0];

                    this.gridPos.x = safe.x;
                    this.gridPos.y = safe.y;
                    this.gridPos.z = safe.z;
            this.updateWorldPosFromGrid();
                    this._enclosureTimer = 0;
                    this.log('Emergency teleport from enclosure to', safe);

                    // 少しエネルギーを消費（ペナルティ）
                    if (this.needs && this.needs.energy) {
                        this.needs.energy = Math.max(10, this.needs.energy - 20);
                    }
                } else {
                    // 本当に最後の手段：真上にテレポート
                    let upY = this.gridPos.y + 1;
                    while (upY < maxHeight && worldData.has(`${this.gridPos.x},${upY},${this.gridPos.z}`)) {
                        upY++;
                    }
                    if (upY < maxHeight) {
                        this.gridPos.y = upY;
                        this.updateWorldPosFromGrid();
                        this._enclosureTimer = 0;
                        this.log('Last resort: teleported upward to', {y: upY});
                    }
                }
            }
        }
    }

}

export { Character };
