const MODULE_ID = "surface-token-occlusion";

const FLAGS = Object.freeze({
  OCCLUDE_ABOVE: "occludeTokensAbove",
  OCCLUDE_BELOW: "occludeTokensBelow",
  ALPHA: "occludedTokenAlpha",
  TRIGGER_ON_HOVER: "triggerOnHover"
});

const DEFAULTS = Object.freeze({
  [FLAGS.OCCLUDE_ABOVE]: false,
  [FLAGS.OCCLUDE_BELOW]: false,
  [FLAGS.ALPHA]: 0,
  [FLAGS.TRIGGER_ON_HOVER]: true
});

const MOUSE_THROTTLE_MS = 33;

/**
 * Client-side map of Token ID -> occluded alpha (0..1) for tokens currently occluded by a surface.
 * Tokens absent from this map are not occluded by this module.
 * @type {Map<string, number>}
 */
let tokenOcclusionAlphas = new Map();

/**
 * Last known canvas mouse position in world coordinates.
 * @type {{x: number, y: number}|null}
 */
let lastMousePosition = null;

/**
 * Re-entrancy guard to avoid redundant recomputations triggered by our own renderFlags.
 * @type {boolean}
 */
let isRecomputing = false;

/**
 * Timestamp of the last mouse-driven recomputation (for lightweight throttling).
 * @type {number}
 */
let lastMouseUpdateTime = 0;

/**
 * Pending trailing-edge throttle timer ID for mouse moves.
 * @type {number|null}
 */
let mouseThrottleTimer = null;

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

/**
 * Read a boolean flag from a RegionBehavior with a default fallback.
 * @param {foundry.documents.RegionBehavior} behavior
 * @param {string} key
 * @param {boolean} fallback
 * @returns {boolean}
 */
function getBooleanFlag(behavior, key, fallback) {
  const val = behavior.getFlag(MODULE_ID, key);
  return typeof val === "boolean" ? val : fallback;
}

/**
 * Read the configured occluded token alpha (clamped to [0, 1]) from a RegionBehavior.
 * @param {foundry.documents.RegionBehavior} behavior
 * @returns {number}
 */
function getAlphaFlag(behavior) {
  const raw = behavior.getFlag(MODULE_ID, FLAGS.ALPHA);
  const num = Number(raw);
  if ( (raw === undefined) || (raw === null) || (raw === "") || Number.isNaN(num) ) {
    return DEFAULTS[FLAGS.ALPHA];
  }
  return Math.min(1, Math.max(0, num));
}

/**
 * Wrap a target prototype method or getter using libWrapper if active, otherwise via direct prototype patch.
 * @param {string} targetPath
 * @param {object} hostObject
 * @param {string} propName
 * @param {Function} wrapperFn
 */
function registerWrapper(targetPath, hostObject, propName, wrapperFn) {
  if ( game.modules.get("lib-wrapper")?.active && globalThis.libWrapper ) {
    globalThis.libWrapper.register(MODULE_ID, targetPath, wrapperFn, "WRAPPER");
    return;
  }

  const descriptor = Object.getOwnPropertyDescriptor(hostObject, propName);
  if ( descriptor?.get ) {
    const originalGetter = descriptor.get;
    Object.defineProperty(hostObject, propName, {
      ...descriptor,
      get() {
        return wrapperFn.call(this, originalGetter.bind(this));
      }
    });
    return;
  }

  const original = hostObject[propName];
  if ( typeof original !== "function" ) {
    console.warn(`${MODULE_ID} | Could not wrap ${targetPath}: original property not found.`);
    return;
  }

  hostObject[propName] = function wrappedMethod(...args) {
    return wrapperFn.call(this, original.bind(this), ...args);
  };
}

/* -------------------------------------------- */
/*  Surface Collection & Occlusion Evaluation   */
/* -------------------------------------------- */

/**
 * Collect all active Define Surface definitions in the current Level that have either
 * `occludeTokensAbove` (with native `occlusion` enabled) or `occludeTokensBelow` enabled.
 * @returns {Array<{
 *   key: string,
 *   region: foundry.documents.RegionDocument,
 *   elevation: number,
 *   hasNativeOcclusion: boolean,
 *   occludeAbove: boolean,
 *   occludeBelow: boolean,
 *   alpha: number,
 *   triggerOnHover: boolean
 * }>}
 */
function getManagedSurfaces() {
  if ( !canvas?.ready || !canvas.scene || !canvas.level ) return [];

  const levelId = canvas.level.id;
  const surfaces = [];

  for ( const region of canvas.scene.regions ) {
    if ( region.hidden ) continue;
    if ( !region.includedInLevel(levelId) ) continue;
    if ( !region.polygonTree || !region.bounds ) continue;

    const bottom = region.elevation.bottom;
    const top = region.elevation.top;
    const flat = bottom === top;

    for ( const behavior of region.behaviors ) {
      if ( behavior.disabled || (behavior.type !== "defineSurface") ) continue;

      const hasNativeOcclusion = Boolean(behavior.system?.occlusion);
      const occludeAbove = hasNativeOcclusion
        && getBooleanFlag(behavior, FLAGS.OCCLUDE_ABOVE, DEFAULTS[FLAGS.OCCLUDE_ABOVE]);
      const occludeBelow = getBooleanFlag(behavior, FLAGS.OCCLUDE_BELOW, DEFAULTS[FLAGS.OCCLUDE_BELOW]);
      if ( !occludeAbove && !occludeBelow ) continue;

      const alpha = getAlphaFlag(behavior);
      const triggerOnHover = getBooleanFlag(behavior, FLAGS.TRIGGER_ON_HOVER, DEFAULTS[FLAGS.TRIGGER_ON_HOVER]);
      const placement = behavior.system.placement;

      const includeBottom = (placement === "bottom") || (placement === "both") || flat;
      const includeTop = !flat && ((placement === "top") || (placement === "both"));

      if ( includeBottom ) {
        surfaces.push({
          key: `${region.id},${bottom}`,
          region,
          elevation: bottom,
          hasNativeOcclusion,
          occludeAbove,
          occludeBelow,
          alpha,
          triggerOnHover
        });
      }
      if ( includeTop ) {
        surfaces.push({
          key: `${region.id},${top}`,
          region,
          elevation: top,
          hasNativeOcclusion,
          occludeAbove,
          occludeBelow,
          alpha,
          triggerOnHover
        });
      }
    }
  }

  surfaces.sort((a, b) => a.elevation - b.elevation);
  return surfaces;
}

/**
 * Determine the effective mouse elevation matching Foundry v14's CanvasOcclusionMask.#onMouseMove,
 * taking into account any currently hovered placeable on the active layer.
 * @returns {number}
 */
function getMouseElevation() {
  let mouseElevation = canvas.level.elevation.base;
  const hoveredPlaceable = canvas.activeLayer?.hover;
  if ( hoveredPlaceable ) {
    const { Drawing, Tile, Token, Region } = foundry.canvas.placeables;
    if ( (hoveredPlaceable instanceof Token) || (hoveredPlaceable instanceof Tile) ) {
      const mesh = hoveredPlaceable.mesh;
      if ( mesh ) mouseElevation = mesh.elevation;
    } else if ( hoveredPlaceable instanceof Drawing ) {
      const shape = hoveredPlaceable.shape;
      if ( shape ) mouseElevation = shape.elevation;
    } else if ( hoveredPlaceable instanceof Region ) {
      mouseElevation = hoveredPlaceable.document.elevation.top;
    } else if ( hoveredPlaceable.document?.schema?.has("elevation") ) {
      mouseElevation = hoveredPlaceable.document.elevation;
    }
  }
  return mouseElevation;
}

/**
 * Yield all surfaces occluded by a point at a given elevation, matching Foundry v14's
 * CanvasOcclusionMask.#getOccludedSurfaces (ascending elevation order, lowest non-enveloping
 * surface rule, and ceiling/envelope semantics).
 * @param {{x: number, y: number}} point
 * @param {number} elevation
 * @param {Array<{key: string, region: foundry.documents.RegionDocument, elevation: number}>} surfaces
 *   Surfaces ordered by elevation in ascending order.
 */
function* getOccludedSurfacesForPoint(point, elevation, surfaces) {
  let lowest;
  for ( const surface of surfaces ) {
    if ( surface.elevation <= elevation ) continue;
    const region = surface.region;
    if ( !region?.polygonTree ) continue;

    const enveloped = region.elevation.bottom <= elevation;
    if ( !enveloped && (surface.elevation > lowest?.elevation) ) continue;

    const ceiling = surface.elevation > region.elevation.bottom;
    const occluded = (enveloped || !ceiling) && region.polygonTree.testPoint(point);
    if ( !occluded ) continue;

    lowest ??= surface;
    yield surface;
  }
}

/**
 * Compute the sets of surface keys currently occluded by non-hover sources (foreground highlight,
 * occludable tokens) and by mouse hover, matching Foundry v14's CanvasOcclusionMask.
 * @returns {{nonHoverKeys: Set<string>, hoveredKeys: Set<string>}}
 */
function computeOccludedSurfaceKeys() {
  const nonHoverKeys = new Set();
  const hoveredKeys = new Set();

  const occludableSurfaces = canvas.scene.getSurfaces({ level: canvas.level.id, occlusion: true });
  if ( !occludableSurfaces.length ) return { nonHoverKeys, hoveredKeys };

  // 1. Highlight Objects (Alt) or non-token layer occludes foreground surfaces
  const highlightForeground = !canvas.tokens.active || canvas.tokens.highlightObjects;
  if ( highlightForeground ) {
    for ( let i = occludableSurfaces.length - 1; i >= 0; i-- ) {
      const surface = occludableSurfaces[i];
      if ( surface.elevation < canvas.level.elevation.top ) break;
      nonHoverKeys.add(surface.key);
    }
  }

  // 2. Occludable tokens positioned beneath surfaces
  const occludableTokens = canvas.tokens._getOccludableTokens();
  const candidateSurfaces = [];
  for ( const token of occludableTokens ) {
    const tokenElevation = token.document.elevation;
    let tokenBounds;
    for ( let i = occludableSurfaces.length - 1; i >= 0; i-- ) {
      const surface = occludableSurfaces[i];
      if ( tokenElevation >= surface.elevation ) break;
      tokenBounds ??= token.bounds;
      if ( !tokenBounds || !tokenBounds.intersects(surface.region.bounds) ) continue;
      candidateSurfaces.push(surface);
    }
    if ( !candidateSurfaces.length ) continue;

    // Reverse so candidateSurfaces is in ascending elevation order for getOccludedSurfacesForPoint
    candidateSurfaces.reverse();
    for ( const point of token.document.getOcclusionTestPoints() ) {
      for ( const surface of getOccludedSurfacesForPoint(point, tokenElevation, candidateSurfaces) ) {
        nonHoverKeys.add(surface.key);
      }
    }
    candidateSurfaces.length = 0;
  }

  // 3. Mouse hover over surfaces from a lower elevation
  const canHover = Boolean(lastMousePosition) && (canvas.mousePositionVisible || canvas.mousePositionExplored);
  if ( canHover ) {
    const mouseElevation = getMouseElevation();
    for ( const surface of getOccludedSurfacesForPoint(lastMousePosition, mouseElevation, occludableSurfaces) ) {
      hoveredKeys.add(surface.key);
    }
  }

  return { nonHoverKeys, hoveredKeys };
}

/**
 * Recompute which tokens on the canvas are occluded by active managed surfaces (above or below)
 * and apply renderFlags only to tokens whose occluded state or alpha changed.
 */
function recomputeTokenOcclusion() {
  if ( isRecomputing ) return;
  if ( !canvas?.ready || !canvas.scene || !canvas.level || !canvas.tokens ) return;

  isRecomputing = true;
  try {
    const managedSurfaces = getManagedSurfaces();
    const nextAlphas = new Map();

    if ( managedSurfaces.length ) {
      const { nonHoverKeys, hoveredKeys } = computeOccludedSurfaceKeys();
      const levelBaseElevation = canvas.level.elevation.base;

      const activeAboveSurfaces = [];
      const activeBelowSurfaces = [];

      for ( const surface of managedSurfaces ) {
        const isOccluded = surface.hasNativeOcclusion
          && (nonHoverKeys.has(surface.key) || (surface.triggerOnHover && hoveredKeys.has(surface.key)));

        if ( surface.occludeAbove && isOccluded ) {
          activeAboveSurfaces.push(surface);
        }
        if ( surface.occludeBelow && (levelBaseElevation >= surface.elevation) ) {
          activeBelowSurfaces.push(surface);
        }
      }

      if ( activeAboveSurfaces.length || activeBelowSurfaces.length ) {
        for ( const token of canvas.tokens.placeables ) {
          if ( token.controlled || token.isPreview || token.destroyed ) continue;

          const tokenElevation = token.document.elevation;
          const tokenBounds = token.bounds;
          const tokenCenter = token.center;
          if ( !tokenBounds || !tokenCenter ) continue;

          let minAlpha;

          // Tokens strictly below a solid floor/surface whose polygon contains them
          for ( const surface of activeBelowSurfaces ) {
            if ( tokenElevation >= surface.elevation ) continue;
            if ( !tokenBounds.intersects(surface.region.bounds) ) continue;
            if ( !surface.region.polygonTree.testPoint(tokenCenter) ) continue;

            minAlpha = 0;
            break;
          }

          // Tokens on or above an occluded surface whose polygon contains them
          if ( minAlpha !== 0 ) {
            for ( const surface of activeAboveSurfaces ) {
              if ( tokenElevation < surface.elevation ) continue;
              if ( !tokenBounds.intersects(surface.region.bounds) ) continue;
              if ( !surface.region.polygonTree.testPoint(tokenCenter) ) continue;

              minAlpha = (minAlpha === undefined) ? surface.alpha : Math.min(minAlpha, surface.alpha);
              if ( minAlpha === 0 ) break;
            }
          }

          if ( minAlpha !== undefined ) {
            nextAlphas.set(token.id, minAlpha);
          }
        }
      }
    }

    const prevAlphas = tokenOcclusionAlphas;
    tokenOcclusionAlphas = nextAlphas;

    const affectedIds = new Set([...prevAlphas.keys(), ...nextAlphas.keys()]);
    for ( const tokenId of affectedIds ) {
      const prevAlpha = prevAlphas.get(tokenId);
      const nextAlpha = nextAlphas.get(tokenId);
      if ( prevAlpha === nextAlpha ) continue;

      const token = canvas.tokens.get(tokenId);
      if ( !token || token.destroyed ) continue;

      const visibilityChanged = (prevAlpha === 0) !== (nextAlpha === 0);
      token.renderFlags.set({
        refreshVisibility: visibilityChanged,
        refreshState: true
      });
    }
  } finally {
    isRecomputing = false;
  }
}

/* -------------------------------------------- */
/*  Throttled Mouse Move Handler                */
/* -------------------------------------------- */

/**
 * Handle canvas mouse movement with lightweight throttling so hover occlusion stays responsive
 * without causing unnecessary per-frame overhead.
 * @param {PIXI.Point} mousePosition
 */
function onCanvasMouseMove(mousePosition) {
  lastMousePosition = mousePosition ? { x: mousePosition.x, y: mousePosition.y } : null;

  const now = performance.now();
  const elapsed = now - lastMouseUpdateTime;
  if ( elapsed >= MOUSE_THROTTLE_MS ) {
    if ( mouseThrottleTimer !== null ) {
      clearTimeout(mouseThrottleTimer);
      mouseThrottleTimer = null;
    }
    lastMouseUpdateTime = now;
    recomputeTokenOcclusion();
  } else if ( mouseThrottleTimer === null ) {
    mouseThrottleTimer = setTimeout(() => {
      mouseThrottleTimer = null;
      lastMouseUpdateTime = performance.now();
      recomputeTokenOcclusion();
    }, MOUSE_THROTTLE_MS - elapsed);
  }
}

/* -------------------------------------------- */
/*  Core Wrappers                               */
/* -------------------------------------------- */

/**
 * Wrap Token#isVisible getter: hide tokens completely when their occluded alpha is 0.
 * Controlled tokens are never hidden by this module.
 * @param {Function} wrapped
 * @returns {boolean}
 */
function tokenIsVisibleWrapper(wrapped) {
  const visible = wrapped();
  if ( !visible ) return false;
  if ( !this.controlled && !this.isPreview && (tokenOcclusionAlphas.get(this.id) === 0) ) {
    return false;
  }
  return true;
}

/**
 * Wrap Token#isInteractable getter: block hover, click, and box-selection when a token is
 * fully hidden by this module (alpha === 0), preventing interaction through upper floors.
 * @param {Function} wrapped
 * @returns {boolean}
 */
function tokenIsInteractableWrapper(wrapped) {
  const interactable = wrapped();
  if ( !interactable ) return false;
  if ( !this.controlled && !this.isPreview && (tokenOcclusionAlphas.get(this.id) === 0) ) {
    return false;
  }
  return true;
}

/**
 * Wrap Token#_refreshState: apply partial alpha when 0 < alpha < 1.
 * Applies to both the Token container (overlays) and Token#mesh.
 * @param {Function} wrapped
 */
function tokenRefreshStateWrapper(wrapped) {
  const result = wrapped();
  if ( this.controlled || this.isPreview ) return result;

  const occludedAlpha = tokenOcclusionAlphas.get(this.id);
  if ( (occludedAlpha !== undefined) && (occludedAlpha > 0) && (occludedAlpha < 1) ) {
    this.alpha *= occludedAlpha;
    if ( this.mesh ) this.mesh.alpha = this.alpha * this.document.alpha;
  }
  return result;
}

/**
 * Wrap CanvasOcclusionMask#_updateOccludedSurfaces so token occlusion stays synchronized with
 * Foundry's native perception updates (token movement, control, Highlight Objects, layer switches).
 * @param {Function} wrapped
 * @param {object} flags
 */
function updateOccludedSurfacesWrapper(wrapped, flags) {
  const result = wrapped(flags);
  recomputeTokenOcclusion();
  return result;
}

/* -------------------------------------------- */
/*  RegionBehaviorConfig UI Injection           */
/* -------------------------------------------- */

/**
 * Inject the three module fields directly below `Cull Tokens` in the `Define Surface` config sheet.
 * @param {foundry.applications.sheets.RegionBehaviorConfig} app
 * @param {HTMLElement} html
 */
function onRenderRegionBehaviorConfig(app, html) {
  const behavior = app.document;
  if ( behavior?.type !== "defineSurface" ) return;

  const cullInput = html.querySelector('[name="system.culling"]');
  const cullGroup = cullInput?.closest(".form-group");
  if ( !cullGroup ) return;

  // Avoid duplicate injection on partial re-renders
  if ( html.querySelector(`[data-surface-token-occlusion="true"]`) ) return;

  const { createFormGroup, createCheckboxInput, createNumberInput } = foundry.applications.fields;
  const RangePicker = foundry.applications.elements?.HTMLRangePickerElement;

  const occludeAbove = getBooleanFlag(behavior, FLAGS.OCCLUDE_ABOVE, DEFAULTS[FLAGS.OCCLUDE_ABOVE]);
  const occludeBelow = getBooleanFlag(behavior, FLAGS.OCCLUDE_BELOW, DEFAULTS[FLAGS.OCCLUDE_BELOW]);
  const occludedAlpha = getAlphaFlag(behavior);
  const triggerOnHover = getBooleanFlag(behavior, FLAGS.TRIGGER_ON_HOVER, DEFAULTS[FLAGS.TRIGGER_ON_HOVER]);

  const fragment = document.createDocumentFragment();

  // 1. Occlude Tokens Above (checkbox)
  const occludeAboveInput = createCheckboxInput({
    name: `flags.${MODULE_ID}.${FLAGS.OCCLUDE_ABOVE}`,
    value: occludeAbove
  });
  const occludeAboveGroup = createFormGroup({
    label: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludeTokensAbove.label"),
    hint: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludeTokensAbove.hint"),
    input: occludeAboveInput,
    rootId: app.id
  });
  occludeAboveGroup.dataset.surfaceTokenOcclusion = "true";
  fragment.appendChild(occludeAboveGroup);

  // 2. Occluded Token Alpha (range picker 0.0 - 1.0, default 0)
  const alphaConfig = {
    name: `flags.${MODULE_ID}.${FLAGS.ALPHA}`,
    value: occludedAlpha,
    min: 0,
    max: 1,
    step: 0.05
  };
  const alphaInput = RangePicker?.create
    ? RangePicker.create(alphaConfig)
    : createNumberInput(alphaConfig);
  const alphaGroup = createFormGroup({
    label: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludedTokenAlpha.label"),
    hint: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludedTokenAlpha.hint"),
    input: alphaInput,
    rootId: app.id
  });
  alphaGroup.dataset.surfaceTokenOcclusion = "true";
  fragment.appendChild(alphaGroup);

  // 3. Trigger on Hover (checkbox, default true)
  const hoverInput = createCheckboxInput({
    name: `flags.${MODULE_ID}.${FLAGS.TRIGGER_ON_HOVER}`,
    value: triggerOnHover
  });
  const hoverGroup = createFormGroup({
    label: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.triggerOnHover.label"),
    hint: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.triggerOnHover.hint"),
    input: hoverInput,
    rootId: app.id
  });
  hoverGroup.dataset.surfaceTokenOcclusion = "true";
  fragment.appendChild(hoverGroup);

  // 4. Occlude Tokens Below (checkbox, default false)
  const occludeBelowInput = createCheckboxInput({
    name: `flags.${MODULE_ID}.${FLAGS.OCCLUDE_BELOW}`,
    value: occludeBelow
  });
  const occludeBelowGroup = createFormGroup({
    label: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludeTokensBelow.label"),
    hint: game.i18n.localize("SURFACE_TOKEN_OCCLUSION.FIELDS.occludeTokensBelow.hint"),
    input: occludeBelowInput,
    rootId: app.id
  });
  occludeBelowGroup.dataset.surfaceTokenOcclusion = "true";
  fragment.appendChild(occludeBelowGroup);

  cullGroup.after(fragment);
}

/* -------------------------------------------- */
/*  Lifecycle & Reactive Hooks                  */
/* -------------------------------------------- */

Hooks.once("init", () => {
  registerWrapper(
    "foundry.canvas.placeables.Token.prototype.isVisible",
    foundry.canvas.placeables.Token.prototype,
    "isVisible",
    tokenIsVisibleWrapper
  );

  registerWrapper(
    "foundry.canvas.placeables.Token.prototype.isInteractable",
    foundry.canvas.placeables.Token.prototype,
    "isInteractable",
    tokenIsInteractableWrapper
  );

  registerWrapper(
    "foundry.canvas.placeables.Token.prototype._refreshState",
    foundry.canvas.placeables.Token.prototype,
    "_refreshState",
    tokenRefreshStateWrapper
  );

  registerWrapper(
    "foundry.canvas.layers.CanvasOcclusionMask.prototype._updateOccludedSurfaces",
    foundry.canvas.layers.CanvasOcclusionMask.prototype,
    "_updateOccludedSurfaces",
    updateOccludedSurfacesWrapper
  );
});

Hooks.on("canvasReady", () => {
  if ( typeof canvas.registerMouseMoveHandler === "function" ) {
    canvas.registerMouseMoveHandler(
      onCanvasMouseMove,
      foundry.canvas.Canvas.MOUSE_MOVE_HANDLER_PRIORITIES.LOW
    );
  }
  recomputeTokenOcclusion();
});

Hooks.on("canvasTearDown", () => {
  if ( mouseThrottleTimer !== null ) {
    clearTimeout(mouseThrottleTimer);
    mouseThrottleTimer = null;
  }
  tokenOcclusionAlphas.clear();
  lastMousePosition = null;
});

Hooks.on("renderRegionBehaviorConfig", onRenderRegionBehaviorConfig);

// Token lifecycle & movement hooks (covers tokens moving above or below the surface)
Hooks.on("controlToken", () => recomputeTokenOcclusion());
Hooks.on("createToken", () => recomputeTokenOcclusion());
Hooks.on("deleteToken", (tokenDoc) => {
  tokenOcclusionAlphas.delete(tokenDoc.id);
  recomputeTokenOcclusion();
});
Hooks.on("updateToken", (tokenDoc, changed) => {
  if ( !tokenDoc.parent?.isView ) return;
  if ( ("x" in changed) || ("y" in changed) || ("elevation" in changed) || ("level" in changed)
    || ("width" in changed) || ("height" in changed) || ("hidden" in changed) ) {
    recomputeTokenOcclusion();
  }
});
Hooks.on("refreshToken", (_token, flags) => {
  if ( !isRecomputing && (flags?.refreshPosition || flags?.refreshElevation) ) {
    recomputeTokenOcclusion();
  }
});

// Region & RegionBehavior hooks (covers toggling flags or editing Region geometry/elevation)
function onRegionOrBehaviorChanged(doc) {
  const scene = doc.parent?.documentName === "Scene" ? doc.parent : doc.parent?.parent;
  if ( scene?.isView ) recomputeTokenOcclusion();
}

Hooks.on("createRegionBehavior", onRegionOrBehaviorChanged);
Hooks.on("updateRegionBehavior", onRegionOrBehaviorChanged);
Hooks.on("deleteRegionBehavior", onRegionOrBehaviorChanged);
Hooks.on("updateRegion", onRegionOrBehaviorChanged);
Hooks.on("deleteRegion", onRegionOrBehaviorChanged);
