// Import `Map` as a value (a class is both), not through a default import:
// MapLibre v6 is ESM-only and no longer has a default export.
import { Map as MapLibreMap } from 'maplibre-gl';
import type { IControl, MapOptions } from 'maplibre-gl';
import type {
  SwipeControlOptions,
  SwipeState,
  SwipeControlEvent,
  SwipeControlEventHandler,
  SwipeControlEventData,
  SwipeOrientation,
  SwipeTheme,
  SwipeLayerSide,
  SwipeLayerProvider,
  LayerInfo,
  CreateSwipeComparisonMap,
  SwipeComparisonMapOptions,
} from './types';

/**
 * Default options for the SwipeControl
 */
const DEFAULT_OPTIONS: Required<
  Omit<
    SwipeControlOptions,
    'className' | 'basemapStyle' | 'basemapLayerIds' | 'excludeLayers' | 'layerProvider' | 'createMap'
  >
> & {
  className: string;
  basemapStyle: string | undefined;
  basemapLayerIds: string[] | undefined;
  excludeLayers: string[];
  layerProvider: SwipeLayerProvider | undefined;
  createMap: CreateSwipeComparisonMap | undefined;
} = {
  orientation: 'vertical',
  position: 50,
  leftLayers: [],
  rightLayers: [],
  showPanel: true,
  collapsed: true,
  title: 'Layer Swipe',
  panelWidth: 280,
  maxHeight: 500,
  className: '',
  mousemove: false,
  active: true,
  basemapStyle: undefined,
  basemapLayerIds: undefined,
  excludeLayers: [],
  selectVisibleByDefault: false,
  closeOnOutsideClick: false,
  theme: 'auto',
  visibleLayersOnly: false,
  layerProvider: undefined,
  createMap: undefined,
};

/**
 * Event handlers map type
 */
type EventHandlersMap = globalThis.Map<
  SwipeControlEvent,
  Set<SwipeControlEventHandler>
>;

/**
 * A MapLibre GL control for swiping between layers to compare them side by side.
 * Uses a dual-map approach with CSS clip-path for true split-screen comparison.
 *
 * @example
 * ```typescript
 * const swipe = new SwipeControl({
 *   orientation: 'vertical',
 *   position: 50,
 *   leftLayers: ['satellite-layer'],
 *   rightLayers: ['streets-layer'],
 * });
 * map.addControl(swipe, 'top-right');
 * ```
 */
export class SwipeControl implements IControl {
  private _map?: MapLibreMap;
  private _comparisonMap?: MapLibreMap;
  private _mapContainer?: HTMLElement;
  private _container?: HTMLElement;
  private _panel?: HTMLElement;
  private _slider?: HTMLElement;
  private _sliderHandle?: HTMLElement;
  private _clipContainer?: HTMLElement;
  private _comparisonContainer?: HTMLElement;
  private _options: Required<
    Omit<
      SwipeControlOptions,
      'className' | 'basemapStyle' | 'basemapLayerIds' | 'excludeLayers' | 'layerProvider'
    >
  > & {
    className: string;
    basemapStyle: string | undefined;
    basemapLayerIds: string[] | undefined;
    excludeLayers: string[];
    layerProvider: SwipeLayerProvider | undefined;
  };
  private _state: SwipeState;
  private _basemapLayerIds: Set<string> = new Set();
  private _originalVisibility: globalThis.Map<string, string> = new globalThis.Map();
  private _eventHandlers: EventHandlersMap = new globalThis.Map();
  private _bounds?: DOMRect;
  private _rafHandle: number | null = null;
  private _rafPendingPosition: number | null = null;

  // Event handler references for cleanup
  private _resizeHandler: (() => void) | null = null;
  private _mapResizeHandler: (() => void) | null = null;
  private _moveHandler: ((e: MouseEvent | TouchEvent) => void) | null = null;
  private _endHandler: (() => void) | null = null;
  private _clickOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private _mouseMoveHandler: ((e: MouseEvent) => void) | null = null;
  private _syncMoveHandler: (() => void) | null = null;
  private _syncMoveEndHandler: (() => void) | null = null;
  private _styleDataHandler: (() => void) | null = null;
  /**
   * The side-assigned layer ids the last visibility pass found on the main
   * map, in style order, or `null` before any pass has read a style. A
   * `styledata` whose style yields a different answer means assigned layers
   * arrived or left since, and the sides are applied again.
   */
  private _appliedLayerSignature: string | null = null;
  /**
   * Whether the comparison map has fired `load`, after which its style accepts
   * layers and layout edits. `isStyleLoaded()` cannot stand in for this: both
   * engines answer `false` there while any source still has tiles loading, so
   * a pass that lands during that window would skip the pane, with nothing to
   * retry it once its `load` handler has already run.
   */
  private _comparisonMapLoaded = false;
  /** Forgets {@link _appliedLayerSignature} when the map's style is replaced. */
  private _styleLoadHandler: (() => void) | null = null;
  /**
   * The `styledata` listener waiting to build the comparison map, while a mount
   * landed on a map whose style was not usable yet. Cleared once it has built
   * the map, or by {@link onRemove}.
   */
  private _comparisonMapHandler: (() => void) | null = null;
  /**
   * Which mount the control is on, bumped by every mount and every removal.
   *
   * A mount defers work — the `styledata` listener above, the `basemapStyle`
   * fetch — and the control can be removed, or removed and mounted again, before
   * any of it runs. Those continuations close over `this`, so without a
   * generation to check against they would carry on against whatever mount is
   * current: appending a second pane or panel and overwriting `_comparisonMap`,
   * leaving the map it replaced with nothing to tear it down.
   */
  private _mountGeneration = 0;
  private _projectionChangeHandler: (() => void) | null = null;
  private _isSyncing: boolean = false;
  private _pendingDefaultSelection: boolean = false;
  private _basemapLoadSettled: boolean = false;

  /**
   * Creates a new SwipeControl instance.
   *
   * @param options - Configuration options for the control
   */
  constructor(options?: Partial<SwipeControlOptions>) {
    this._options = { ...DEFAULT_OPTIONS, ...options } as Required<
      Omit<
        SwipeControlOptions,
        'className' | 'basemapStyle' | 'basemapLayerIds' | 'excludeLayers' | 'layerProvider'
      >
    > & {
      className: string;
      basemapStyle: string | undefined;
      basemapLayerIds: string[] | undefined;
      excludeLayers: string[];
      layerProvider: SwipeLayerProvider | undefined;
    };
    this._state = {
      collapsed: this._options.collapsed,
      position: this._options.position,
      orientation: this._options.orientation,
      leftLayers: [...this._options.leftLayers],
      rightLayers: [...this._options.rightLayers],
      isDragging: false,
      active: this._options.active,
    };
    // Defer the default selection until the map (and basemap) are ready in
    // onAdd; only when the caller did not preselect any layers.
    this._pendingDefaultSelection =
      this._options.selectVisibleByDefault &&
      this._state.leftLayers.length === 0 &&
      this._state.rightLayers.length === 0;
  }

  /**
   * Called when the control is added to the map.
   * Implements the IControl interface.
   *
   * @param map - The MapLibre GL map instance
   * @returns The control's container element
   */
  onAdd(map: MapLibreMap): HTMLElement {
    // A control can be mounted twice without an `onRemove` in between: a host
    // that repositions it removes and re-adds the same instance, and some map
    // engines re-add plugin controls of their own accord after a style change.
    // The mount below overwrites the element references, so whatever the
    // previous mount left in the map container — the slider, the clipped pane,
    // and the comparison map inside it, a live WebGL context — would be
    // orphaned there with nothing holding a reference to tear it down.
    if (this._mapContainer) this.onRemove();

    // A mount that throws part-way has already put things on the map: the
    // clipped pane and its comparison map (a live WebGL context), the slider,
    // the panel. The host never receives an element for a mount that threw, so
    // it has nothing to call `onRemove` on and all of that would stay on the
    // map forever. Tear down whatever got that far, then let the throw out.
    try {
      return this._mount(map);
    } catch (error) {
      this.onRemove();
      throw error;
    }
  }

  /**
   * Build this control's DOM on `map` and return its container element.
   *
   * Split out of {@link onAdd} so a partial mount can be unwound there.
   *
   * @param map - The map this control is being added to.
   * @returns The control's container element.
   */
  private _mount(map: MapLibreMap): HTMLElement {
    const generation = ++this._mountGeneration;
    this._map = map;
    this._mapContainer = map.getContainer();

    // Get initial bounds first (needed for slider positioning)
    this._updateBounds();

    // Defer building the comparison map until the swipe tool is active so
    // dormant controls (e.g., mounted inside ControlGrid with active: false)
    // do not create an extra WebGL context or paint a split overlay before
    // the user activates swipe.
    if (this._state.active) {
      this._ensureComparisonMap(generation);
    }

    // Create UI elements
    this._container = this._createContainer();
    this._slider = this._createSlider();

    // Basemap layer ids handed over directly need no fetch, so the grouped
    // "Basemap" entry is ready before the panel is built — same as the
    // post-fetch path below, minus the await.
    if (this._options.basemapLayerIds) {
      this._basemapLayerIds = new Set(this._options.basemapLayerIds);
      this._basemapLoadSettled = true;
    }

    // Load basemap style if provided, then create panel
    if (this._options.basemapStyle && !this._options.basemapLayerIds) {
      this._loadBasemapStyle(this._options.basemapStyle).then(() => {
        // A removal, or a removal and a fresh mount, can land before the fetch
        // answers; this panel belongs to the mount that asked for it.
        if (generation !== this._mountGeneration) return;
        // Basemap layer IDs are now known, so the grouped "Basemap" entry is
        // selectable — apply the default selection before building the panel so
        // its checkboxes render in the correct state.
        this._applyDefaultSelectionIfPending();
        if (this._options.showPanel && this._mapContainer) {
          this._panel = this._createPanel();
          this._mapContainer.appendChild(this._panel);
          if (!this._state.collapsed) {
            this._panel.classList.add('expanded');
            requestAnimationFrame(() => {
              this._updatePanelPosition();
            });
          }
        }
      });
    } else if (this._options.showPanel) {
      this._applyDefaultSelectionIfPending();
      this._panel = this._createPanel();
      this._mapContainer.appendChild(this._panel);
    }

    // Append slider to map container
    this._mapContainer.appendChild(this._slider);

    // Setup event listeners
    this._setupEventListeners();

    // Apply initial clip and layer visibility
    this._updateClip();
    this._updateLayerVisibility();

    // Apply initial active state: when starting inactive (before the user has
    // ever activated swipe), keep the slider hidden so dormant controls do not
    // draw a vertical divider down the middle of the map.
    if (!this._state.active && this._slider) {
      this._slider.style.display = 'none';
      this._slider.classList.add('swipe-slider-locked');
    }

    // Initial panel state (only if the panel was built synchronously above;
    // the fetch path handles its own)
    if (this._panel && !this._state.collapsed) {
      this._panel.classList.add('expanded');
      requestAnimationFrame(() => {
        this._updatePanelPosition();
      });
    }

    return this._container;
  }

  /**
   * Called when the control is removed from the map.
   * Implements the IControl interface.
   */
  onRemove(): void {
    // Nothing this mount deferred belongs to the control any more.
    this._mountGeneration += 1;
    this._appliedLayerSignature = null;
    this._clearComparisonMapHandler();
    // Remove event listeners
    this._removeEventListeners();
    if (this._rafHandle !== null) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    this._rafPendingPosition = null;

    // Remove comparison map. Notify the provider first so it can drop any
    // overlay it mounted on the comparison map before that map is destroyed.
    if (this._comparisonMap) {
      try {
        this._options.layerProvider?.detachComparison?.();
      } catch {
        // A provider fault must not block control teardown.
      }
      this._comparisonMap.remove();
      this._comparisonMap = undefined;
      this._comparisonMapLoaded = false;
    }

    // Remove comparison container
    this._comparisonContainer?.parentNode?.removeChild(this._comparisonContainer);
    this._clipContainer?.parentNode?.removeChild(this._clipContainer);

    // Remove DOM elements
    this._slider?.parentNode?.removeChild(this._slider);
    this._panel?.parentNode?.removeChild(this._panel);
    this._container?.parentNode?.removeChild(this._container);

    this._map = undefined;
    this._mapContainer = undefined;
    this._container = undefined;
    this._slider = undefined;
    this._panel = undefined;
    this._clipContainer = undefined;
    this._comparisonContainer = undefined;
    this._eventHandlers.clear();
  }

  /**
   * Gets the current slider position as percentage (0-100).
   *
   * @returns The current position
   */
  getPosition(): number {
    return this._state.position;
  }

  /**
   * Sets the slider position.
   *
   * @param position - The position as percentage (0-100)
   */
  setPosition(position: number): void {
    const clampedPosition = Math.max(0, Math.min(100, position));
    if (clampedPosition !== this._state.position) {
      this._state.position = clampedPosition;
      this._updateSliderPosition();
      this._updateClip();
      this._emit('slide');
      this._emit('statechange');
    }
  }

  /**
   * Gets the current state of the control.
   *
   * @returns The current state
   */
  getState(): SwipeState {
    return { ...this._state };
  }

  /**
   * Sets the layers for the left/top side.
   *
   * @param layerIds - Array of layer IDs
   */
  setLeftLayers(layerIds: string[]): void {
    this._state.leftLayers = [...layerIds];
    this._updateLayerVisibility();
    this._updateLayerCheckboxes();
    this._emit('layerchange');
    this._emit('statechange');
  }

  /**
   * Sets the layers for the right/bottom side.
   *
   * @param layerIds - Array of layer IDs
   */
  setRightLayers(layerIds: string[]): void {
    this._state.rightLayers = [...layerIds];
    this._updateLayerVisibility();
    this._updateLayerCheckboxes();
    this._emit('layerchange');
    this._emit('statechange');
  }

  /**
   * Gets the color scheme the button and panel are set to.
   *
   * @returns The current theme
   */
  getTheme(): SwipeTheme {
    return this._options.theme;
  }

  /**
   * Sets the color scheme of the button and panel.
   *
   * @param theme - 'auto' to follow `prefers-color-scheme`, or 'light' / 'dark'
   */
  setTheme(theme: SwipeTheme): void {
    if (theme === this._options.theme) return;
    this._options.theme = theme;
    this._applyTheme(this._container);
    this._applyTheme(this._panel);
  }

  /**
   * Mark an element with the forced theme class, or none for 'auto'.
   *
   * @param element - The button container or the panel, if built
   */
  private _applyTheme(element: HTMLElement | undefined): void {
    if (!element) return;
    element.classList.toggle('swipe-theme-light', this._options.theme === 'light');
    element.classList.toggle('swipe-theme-dark', this._options.theme === 'dark');
  }

  /**
   * Sets the orientation of the swipe control.
   *
   * @param orientation - The orientation ('vertical' or 'horizontal')
   */
  setOrientation(orientation: SwipeOrientation): void {
    if (orientation !== this._state.orientation) {
      this._state.orientation = orientation;
      this._updateSliderOrientation();
      this._updateClip();
      this._updateOrientationSelect();
      this._emit('orientationchange');
      this._emit('statechange');
    }
  }

  /**
   * Loads the basemap style JSON and extracts layer IDs.
   *
   * @param styleUrl - The URL of the basemap style JSON
   */
  private async _loadBasemapStyle(styleUrl: string): Promise<void> {
    try {
      const response = await fetch(styleUrl);
      if (!response.ok) {
        console.warn(`Failed to load basemap style from ${styleUrl}`);
        return;
      }
      const style = await response.json();
      if (style.layers && Array.isArray(style.layers)) {
        this._basemapLayerIds = new Set(
          style.layers.map((layer: { id: string }) => layer.id)
        );
      }
    } catch (error) {
      console.warn(`Error loading basemap style: ${error}`);
    } finally {
      // Mark the basemap load as settled (success or failure) so the default
      // layer selection can proceed once grouping info is as complete as it
      // will get.
      this._basemapLoadSettled = true;
    }
  }

  /**
   * Whether basemap grouping info is ready for the default selection.
   * When a basemap style is configured we wait until it has loaded so the
   * grouped "Basemap" entry is selected instead of its raw layer IDs.
   *
   * @returns Whether the default selection can safely read the layer list
   */
  private _basemapReady(): boolean {
    return (
      !this._options.basemapStyle ||
      !!this._options.basemapLayerIds ||
      this._basemapLoadSettled
    );
  }

  /**
   * Applies the deferred default selection if it is pending and the map is
   * ready. Puts every visible, non-excluded layer on the left and keeps only
   * the basemap on the right, so the panel matches what is rendered on launch
   * and the swipe shows an immediate overlay-vs-basemap comparison instead of
   * two identical halves.
   *
   * @returns Whether the default selection was applied on this call
   */
  private _applyDefaultSelectionIfPending(): boolean {
    if (!this._pendingDefaultSelection) return false;
    if (!this._map || !this._basemapReady()) return false;

    const visibleIds = this.getLayers()
      .filter((layer) => layer.visible)
      .map((layer) => layer.id);
    // Style not ready yet (no layers) — stay pending and retry later.
    if (visibleIds.length === 0) return false;

    this._pendingDefaultSelection = false;
    this._state.leftLayers = [...visibleIds];
    this._state.rightLayers = this._defaultRightLayers(visibleIds);
    this._updateLayerCheckboxes();
    this._updateLayerVisibility();
    return true;
  }

  /**
   * Picks the right-side layers for the default selection. Keeps only the
   * basemap so the two halves differ out of the box; when there is no grouped
   * basemap it falls back to the bottom-most layer (and to all layers when a
   * single layer is the only thing to show).
   *
   * @param visibleIds - The visible, non-excluded layer IDs (bottom to top)
   * @returns The layer IDs to show on the right side by default
   */
  private _defaultRightLayers(visibleIds: string[]): string[] {
    if (visibleIds.includes('__basemap__')) return ['__basemap__'];
    if (visibleIds.length > 1) return [visibleIds[0]];
    return [...visibleIds];
  }

  /**
   * Gets information about all layers in the map.
   * When basemapStyle is provided, basemap layers are grouped as a single "Basemap" entry.
   *
   * @returns Array of layer information
   */
  /**
   * Checks if a layer ID matches any of the exclude patterns.
   * Supports glob-style wildcards (* matches any characters).
   *
   * @param layerId - The layer ID to check
   * @returns Whether the layer should be excluded
   */
  private _isLayerExcluded(layerId: string): boolean {
    for (const pattern of this._options.excludeLayers) {
      // Convert glob pattern to regex
      const regexPattern = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special regex chars except *
        .replace(/\*/g, '.*'); // Convert * to .*
      const regex = new RegExp(`^${regexPattern}$`);
      if (regex.test(layerId)) {
        return true;
      }
    }
    return false;
  }

  /**
   * A map's style, or `undefined` while it is still loading.
   *
   * MapLibre's `getStyle()` answers `undefined` until the style has loaded;
   * mapbox-gl's throws `Style is not done loading` instead. Both engines reach
   * this control through the same `IControl` surface, and a host that swaps the
   * basemap re-mounts it while `setStyle` is still in flight: every read below
   * was written against MapLibre's contract, so on a Mapbox host that throw
   * escaped halfway through `onAdd`, leaving the clipped pane and its live
   * comparison map on the map with nothing holding a reference to them
   * (opengeos/GeoLibre#2430).
   *
   * Reading the style through here gives both engines the one contract:
   * nothing to work with yet, try again on the next `styledata`.
   *
   * @param map - The map to read, if there is one.
   * @returns The style, or `undefined` when it is unavailable.
   */
  private _styleOf(map: MapLibreMap | undefined): ReturnType<MapLibreMap['getStyle']> | undefined {
    if (!map) return undefined;
    try {
      return map.getStyle();
    } catch {
      return undefined;
    }
  }

  getLayers(): LayerInfo[] {
    if (!this._map) return [];

    const style = this._styleOf(this._map);
    if (!style || !style.layers) return [];

    const layers: LayerInfo[] = [];
    let hasBasemap = false;

    for (const layer of style.layers) {
      // Check if this layer should be excluded
      if (this._isLayerExcluded(layer.id)) {
        continue;
      }

      // Check if this layer belongs to the basemap
      if (this._basemapLayerIds.has(layer.id)) {
        // Add a single "Basemap" entry for all basemap layers
        if (!hasBasemap) {
          hasBasemap = true;
          layers.push({
            id: '__basemap__',
            type: 'basemap',
            source: '',
            visible: true,
          });
        }
        // Skip adding individual basemap layers
        continue;
      }

      layers.push({
        id: layer.id,
        type: layer.type,
        source: (layer as { source?: string }).source || '',
        visible: this._map!.getLayoutProperty(layer.id, 'visibility') !== 'none',
      });
    }

    // Append provider layers (deck.gl / custom layers MapLibre omits from
    // getStyle()). They draw on top of the style layers, so appending them here
    // -- after the bottom-to-top native list -- keeps the panel's stack order
    // right once _getDisplayLayers() reverses it. Exclude patterns apply to them
    // too, for parity with native layers.
    if (this._options.layerProvider) {
      const existingLayerIds = new Set(layers.map((layer) => layer.id));
      for (const providerLayer of this._options.layerProvider.getLayers()) {
        if (this._isLayerExcluded(providerLayer.id)) continue;
        // An interleaved custom/deck layer can be visible through getStyle()
        // and still need a provider to mirror it onto the comparison map.
        // Keep the provider behavior, but do not render a second panel row for
        // the same logical layer id.
        if (existingLayerIds.has(providerLayer.id)) continue;
        layers.push({
          id: providerLayer.id,
          type: providerLayer.type,
          source: '',
          visible: providerLayer.visible,
        });
        existingLayerIds.add(providerLayer.id);
      }
    }

    return layers;
  }

  /**
   * Returns the layers to render in the panel's left/right lists. With
   * `visibleLayersOnly` enabled this filters out hidden, unselected layers so
   * the lists track the active working set; a hidden layer that is still
   * selected on either side is kept (the control itself hides right-only
   * layers on the main map, so their live visibility would otherwise drop them
   * from the list). Without the option it returns every layer, matching the
   * previous behavior.
   *
   * @returns The layers to show in the panel
   */
  private _getPanelLayers(): LayerInfo[] {
    const layers = this.getLayers();
    if (!this._options.visibleLayersOnly) return layers;
    return layers.filter(
      (layer) =>
        layer.visible ||
        this._state.leftLayers.includes(layer.id) ||
        this._state.rightLayers.includes(layer.id)
    );
  }

  /**
   * Returns the panel layers in top-to-bottom display order. `getLayers()`
   * follows MapLibre's paint order (bottom layer first), which is the reverse
   * of how layer managers usually present a stack (top layer first). The panel
   * reverses it so its left/right lists mirror the host's layer manager, with
   * the top-most layer at the top and the grouped basemap at the bottom.
   *
   * @returns The panel layers ordered top-of-stack first
   */
  private _getDisplayLayers(): LayerInfo[] {
    return [...this._getPanelLayers()].reverse();
  }

  /**
   * Gets the actual layer IDs for a given layer ID.
   * If the layer ID is '__basemap__', returns all basemap layer IDs.
   *
   * @param layerId - The layer ID
   * @returns Array of actual layer IDs
   */
  private _getActualLayerIds(layerId: string): string[] {
    if (layerId === '__basemap__') {
      return Array.from(this._basemapLayerIds);
    }
    return [layerId];
  }

  /**
   * Registers an event handler.
   *
   * @param event - The event type to listen for
   * @param handler - The callback function
   */
  on(event: SwipeControlEvent, handler: SwipeControlEventHandler): void {
    if (!this._eventHandlers.has(event)) {
      this._eventHandlers.set(event, new Set());
    }
    this._eventHandlers.get(event)!.add(handler);
  }

  /**
   * Removes an event handler.
   *
   * @param event - The event type
   * @param handler - The callback function to remove
   */
  off(event: SwipeControlEvent, handler: SwipeControlEventHandler): void {
    this._eventHandlers.get(event)?.delete(handler);
  }

  /**
   * Toggles the collapsed state of the control panel.
   */
  toggle(): void {
    this._state.collapsed = !this._state.collapsed;

    if (this._panel) {
      if (this._state.collapsed) {
        this._panel.classList.remove('expanded');
      } else {
        this._panel.classList.add('expanded');
        this._updatePanelPosition();
      }
    }

    // Emit events regardless of panel existence
    if (this._state.collapsed) {
      this._emit('collapse');
    } else {
      this._emit('expand');
    }

    this._emit('statechange');
  }

  /**
   * Expands the control panel.
   */
  expand(): void {
    if (this._state.collapsed) {
      this.toggle();
    }
  }

  /**
   * Collapses the control panel.
   */
  collapse(): void {
    if (!this._state.collapsed) {
      this.toggle();
    }
  }

  /**
   * Sets whether the swipe tool is active.
   * When inactive, the slider and comparison map are hidden and drag is disabled.
   *
   * @param active - Whether the swipe tool should be active
   */
  setActive(active: boolean): void {
    if (active === this._state.active) return;

    this._state.active = active;

    if (active) {
      // Build the comparison map lazily if the control mounted inactive.
      this._ensureComparisonMap(this._mountGeneration);
      // Show slider and clip container, and unlock the slider for dragging
      if (this._slider) this._slider.style.display = '';
      if (this._clipContainer) this._clipContainer.style.display = '';
      this._slider?.classList.remove('swipe-slider-locked');
      this._updateBounds();
      this._updateSliderPosition();
      // Resize comparison map after container becomes visible again
      if (this._comparisonMap) {
        this._comparisonMap.resize();
      }
      this._updateClip();
      this._updateLayerVisibility();
      this._emit('activate');
    } else {
      // Freeze the comparison in place instead of tearing it down: keep the
      // split view and slider visible, but lock the slider so it can no longer
      // be dragged (drag is also guarded in _onDragStart). Hiding the whole
      // comparison here previously left the panel's layer/orientation controls
      // referencing a view that was no longer on screen. See issue #842.
      this._slider?.classList.add('swipe-slider-locked');
      this._emit('deactivate');
    }

    this._updateActiveToggle();
    this._emit('statechange');
  }

  /**
   * Gets whether the swipe tool is currently active.
   *
   * @returns Whether the swipe tool is active
   */
  isActive(): boolean {
    return this._state.active;
  }

  /**
   * Gets the map instance.
   *
   * @returns The MapLibre GL map instance or undefined if not added to a map
   */
  getMap(): MapLibreMap | undefined {
    return this._map;
  }

  /**
   * Gets the comparison map instance.
   *
   * @returns The comparison map instance or undefined
   */
  getComparisonMap(): MapLibreMap | undefined {
    return this._comparisonMap;
  }

  /**
   * Re-reads the layer lists (native plus any `layerProvider` layers),
   * rebuilds the panel rows, and re-applies side visibility. Call this when the
   * set of provider layers changes -- a custom/deck layer added or removed --
   * because those layers are invisible to the `styledata` event the control
   * otherwise refreshes on. A no-op-safe convenience for hosts with a provider.
   */
  refreshLayers(): void {
    this._applyDefaultSelectionIfPending();
    this._refreshLayerList();
    this._updateLayerVisibility();
  }

  /**
   * Gets the control container element.
   *
   * @returns The container element or undefined if not added to a map
   */
  getContainer(): HTMLElement | undefined {
    return this._container;
  }

  /**
   * Emits an event to all registered handlers.
   *
   * @param event - The event type to emit
   */
  private _emit(event: SwipeControlEvent): void {
    const handlers = this._eventHandlers.get(event);
    if (handlers) {
      const eventData: SwipeControlEventData = {
        type: event,
        state: this.getState(),
        position: this._state.position,
      };
      handlers.forEach((handler) => handler(eventData));
    }
  }

  /**
   * Creates the comparison map that overlays the original map.
   * The comparison map shows the "right" layers and is clipped.
   */
  /** Take the pending comparison-map listener off the map, if one is waiting. */
  private _clearComparisonMapHandler(): void {
    if (!this._comparisonMapHandler) return;
    this._map?.off('styledata', this._comparisonMapHandler);
    this._comparisonMapHandler = null;
  }

  /**
   * Build the comparison map overlay as soon as the host map's style is
   * readable, deferring via a `styledata` listener if the style is not ready.
   */
  private _ensureComparisonMap(generation: number): void {
    if (!this._map || this._comparisonMap || this._comparisonMapHandler) return;
    if (this._styleOf(this._map)) {
      this._createComparisonMap();
      if (this._comparisonMap) {
        this._setupMapSync();
      }
    } else {
      // `styledata` fires for every style change, not only a finished load, so
      // the first one can still find nothing to build the pane from. The
      // listener therefore stays on until it succeeds instead of being consumed
      // by that first event, which would leave the control with no pane at all.
      const buildWhenReady = () => {
        if (generation !== this._mountGeneration) return;
        this._createComparisonMap();
        if (!this._comparisonMap) return;
        this._clearComparisonMapHandler();
        this._setupMapSync();
        this._applyDefaultSelectionIfPending();
        this._updateClip();
        this._updateLayerVisibility();
      };
      this._comparisonMapHandler = buildWhenReady;
      this._map.on('styledata', buildWhenReady);
    }
  }

  private _createComparisonMap(): void {
    if (!this._map || !this._mapContainer) return;

    // Read the map's configuration before building anything. Without a style
    // there is no comparison map to build, and a clip container appended ahead
    // of that check would stay on the map with nothing inside it -- and nothing
    // to tear it down, since the caller has no pane to remove.
    const currentStyle = this._styleOf(this._map);
    if (!currentStyle) {
      console.warn('SwipeControl: No map style found, comparison map not created');
      return;
    }
    const center = this._map.getCenter();
    const zoom = this._map.getZoom();
    const bearing = this._map.getBearing();
    const pitch = this._map.getPitch();

    // Create clip container that will hold the comparison map
    this._clipContainer = document.createElement('div');
    this._clipContainer.className = 'swipe-clip-container';
    this._clipContainer.style.cssText = `
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 1;
      overflow: hidden;
    `;

    // Create container for comparison map
    this._comparisonContainer = document.createElement('div');
    this._comparisonContainer.className = 'swipe-comparison-map';
    this._comparisonContainer.style.cssText = `
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    `;

    this._clipContainer.appendChild(this._comparisonContainer);
    this._mapContainer.appendChild(this._clipContainer);

    // Keep the comparison overlay above the base map's canvas. A host may raise
    // the canvas's own z-index (e.g. to stack effect canvases beneath it, as
    // happens under globe projection), which would otherwise paint the base map
    // over this overlay and hide the "right" layers entirely. The slider and
    // panel sit at much higher z-indexes, so they stay above the overlay.
    this._clipContainer.style.zIndex = String(this._getOverlayZIndex());

    // Create comparison map with the same style. Only the subset of MapOptions
    // both Style Spec engines accept, so `createMap` can build it with the
    // host's own engine (mapbox-gl) instead of maplibre-gl.
    const mapOptions: SwipeComparisonMapOptions = {
      container: this._comparisonContainer,
      style: currentStyle,
      center: center,
      zoom: zoom,
      bearing: bearing,
      pitch: pitch,
      interactive: false, // No interaction - synced with main map
      attributionControl: false,
    };

    this._comparisonMap = this._options.createMap
      ? this._options.createMap(mapOptions)
      : new MapLibreMap(mapOptions as MapOptions);

    // Wait for comparison map to load before syncing
    this._comparisonMapLoaded = false;
    this._comparisonMap.on('load', () => {
      this._comparisonMapLoaded = true;
      const projection = this._map?.getProjection();
      if (projection) {
        this._comparisonMap?.setProjection(projection);
      }
      this._applyDefaultSelectionIfPending();
      this._updateLayerVisibility();
      this._updateClip();
    });
  }

  /**
   * Updates layer visibility on both maps.
   * Main map shows left layers, comparison map shows right layers.
   */
  private _updateLayerVisibility(): void {
    if (!this._map) return;

    // Expand __basemap__ to actual layer IDs
    const expandLayers = (layerIds: string[]): Set<string> => {
      const expanded = new Set<string>();
      for (const id of layerIds) {
        for (const actualId of this._getActualLayerIds(id)) {
          expanded.add(actualId);
        }
      }
      return expanded;
    };

    const leftSet = expandLayers(this._state.leftLayers);
    const rightSet = expandLayers(this._state.rightLayers);

    const style = this._styleOf(this._map);
    if (!style || !style.layers) return;
    this._appliedLayerSignature = this._assignedLayerSignature(style.layers);

    // Update main map: show left layers, hide right-only layers,
    // restore original visibility for layers not in either list
    style.layers.forEach((layer) => {
      const isLeft = leftSet.has(layer.id);
      const isRight = rightSet.has(layer.id);

      try {
        if (isLeft || isRight) {
          // Save original visibility before we modify it
          if (!this._originalVisibility.has(layer.id)) {
            const vis = this._map!.getLayoutProperty(layer.id, 'visibility');
            this._originalVisibility.set(layer.id, vis ?? 'visible');
          }

          if (isRight && !isLeft) {
            // Hide on main map (shown on comparison map instead)
            this._map!.setLayoutProperty(layer.id, 'visibility', 'none');
          } else {
            // Show on main map (selected for left or both)
            this._map!.setLayoutProperty(layer.id, 'visibility', 'visible');
          }
        } else if (this._originalVisibility.has(layer.id)) {
          // Restore original visibility for layers no longer in either set
          this._map!.setLayoutProperty(
            layer.id,
            'visibility',
            this._originalVisibility.get(layer.id)!
          );
          this._originalVisibility.delete(layer.id);
        }
      } catch {
        // Layer may not exist
      }
    });

    // Update comparison map: show right layers, hide everything else
    if (
      this._comparisonMap &&
      (this._comparisonMapLoaded || this._comparisonMap.isStyleLoaded())
    ) {
      try {
        // Sync any layers from the main map that don't exist on the comparison map
        this._syncLayersToComparisonMap(rightSet);

        const compStyle = this._styleOf(this._comparisonMap);
        if (compStyle && compStyle.layers) {
          compStyle.layers.forEach((layer) => {
            const isRight = rightSet.has(layer.id);

            try {
              if (isRight) {
                // Show on comparison map
                this._comparisonMap!.setLayoutProperty(
                  layer.id,
                  'visibility',
                  'visible'
                );
              } else {
                // Hide on comparison map (shown on main map or not selected)
                this._comparisonMap!.setLayoutProperty(
                  layer.id,
                  'visibility',
                  'none'
                );
              }
            } catch {
              // Layer may not exist on comparison map
            }
          });
        }
      } catch {
        // Style may not be loaded yet
      }
    }

    // Provider layers are invisible to getStyle(), so the dual-map passes above
    // never touch them. Resolve each one's side from the same left/right sets
    // and hand it to the provider, which owns rendering it on the main map
    // and/or the comparison map. Runs even before the comparison map exists so
    // the provider can render on the main map immediately; the comparison map's
    // 'load' handler calls this again with the map once it is ready.
    const provider = this._options.layerProvider;
    if (provider) {
      for (const providerLayer of provider.getLayers()) {
        const isLeft = leftSet.has(providerLayer.id);
        const isRight = rightSet.has(providerLayer.id);
        const side: SwipeLayerSide =
          isLeft && isRight
            ? 'both'
            : isLeft
              ? 'left'
              : isRight
                ? 'right'
                : 'none';
        try {
          provider.applySide(providerLayer.id, side, this._comparisonMap);
        } catch {
          // A provider fault must not break the native layer sync above.
        }
      }
    }
  }

  /**
   * The ids of the main map's style layers that either side is assigned, in
   * style order, joined into one comparable string.
   *
   * @param layers - The main map's current style layers.
   * @returns The signature {@link _appliedLayerSignature} is compared against.
   */
  private _assignedLayerSignature(layers: ReadonlyArray<{ id: string }>): string {
    const assigned = new Set(
      [...this._state.leftLayers, ...this._state.rightLayers].flatMap((id) =>
        this._getActualLayerIds(id)
      )
    );
    return layers
      .filter((layer) => assigned.has(layer.id))
      .map((layer) => layer.id)
      .join('\n');
  }

  /**
   * Apply the sides again when layers they are assigned have been added to or
   * removed from the main map since the last pass.
   *
   * A host can mount the control, or swap the style under it, before its own
   * layers are on the map: an engine that rebuilds its layers after
   * `style.load` re-adds them one `addLayer` at a time. The pass the mount
   * runs then matches nothing, and nothing else would run another, so a
   * right-side layer came back drawn on the main map and never reached the
   * comparison pane (opengeos/GeoLibre#2434). Only a change in which assigned
   * layers exist, or a replaced style (`style.load` forgets the signature),
   * triggers a pass, so a host's own visibility edits, which fire `styledata`
   * too, are left alone.
   */
  private _reapplySidesIfLayersChanged(): void {
    const style = this._styleOf(this._map);
    if (!style || !style.layers) return;
    if (this._assignedLayerSignature(style.layers) === this._appliedLayerSignature) return;
    this._updateLayerVisibility();
  }

  /**
   * Syncs layers from the main map to the comparison map.
   * Copies sources and layers that exist on the main map but not on the comparison map.
   *
   * @param rightSet - Set of layer IDs selected for the right side
   */
  private _syncLayersToComparisonMap(rightSet: Set<string>): void {
    if (!this._map || !this._comparisonMap) return;

    const mainStyle = this._styleOf(this._map);
    if (!mainStyle || !mainStyle.layers) return;

    const compStyle = this._styleOf(this._comparisonMap);
    const existingCompLayerIds = new Set(
      compStyle?.layers?.map((l) => l.id) || []
    );

    for (const layer of mainStyle.layers) {
      if (!rightSet.has(layer.id)) continue;
      if (existingCompLayerIds.has(layer.id)) continue;

      // Copy the source if it doesn't exist on the comparison map
      const sourceId = (layer as { source?: string }).source;
      if (sourceId) {
        try {
          const existingSource = this._comparisonMap.getSource(sourceId);
          if (!existingSource) {
            const mainSource = this._map.getSource(sourceId);
            if (mainSource) {
              // Serialize the source spec from the main map style
              const sourceSpec = mainStyle.sources?.[sourceId];
              if (sourceSpec) {
                this._comparisonMap.addSource(sourceId, sourceSpec);
              }
            }
          }
        } catch {
          // Source may already exist or fail to add
        }
      }

      // Copy the layer to the comparison map
      try {
        // Get the full layer spec from the main map style
        const layerSpec = mainStyle.layers.find((l) => l.id === layer.id);
        if (layerSpec) {
          this._comparisonMap.addLayer(layerSpec);
        }
      } catch {
        // Layer may already exist or fail to add
      }
    }
  }

  /**
   * Updates the clip-path on the comparison map container.
   */
  /**
   * Computes a z-index for the comparison overlay that sits just above the base
   * map's canvas. Falls back to 1 when the canvas uses the default (`auto`)
   * stacking, preserving the previous behavior for hosts that do not raise it.
   *
   * @returns The z-index to apply to the clip container.
   */
  private _getOverlayZIndex(): number {
    const fallback = 1;
    if (!this._map || typeof window === 'undefined') return fallback;
    try {
      const canvas = this._map.getCanvas();
      const raw = window.getComputedStyle(canvas).zIndex;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed + 1 : fallback;
    } catch {
      return fallback;
    }
  }

  private _updateClip(): void {
    if (!this._clipContainer || !this._bounds) return;

    const snapped = this._getSnappedPosition();
    if (snapped === null) return;
    const width = this._bounds.width;
    const height = this._bounds.height;

    // Clear any legacy clip-path styles for stability.
    this._clipContainer.style.clipPath = '';
    (this._clipContainer.style as CSSStyleDeclaration & {
      webkitClipPath?: string;
    }).webkitClipPath = '';

    if (this._state.orientation === 'vertical') {
      const left = Math.max(0, Math.min(width, snapped));
      const visibleWidth = Math.max(0, width - left);
      this._clipContainer.style.left = `${left}px`;
      this._clipContainer.style.top = '0px';
      this._clipContainer.style.width = `${visibleWidth}px`;
      this._clipContainer.style.height = `${height}px`;
      if (this._comparisonContainer) {
        this._comparisonContainer.style.left = `${-left}px`;
        this._comparisonContainer.style.top = '0px';
        this._comparisonContainer.style.width = `${width}px`;
        this._comparisonContainer.style.height = `${height}px`;
      }
    } else {
      const top = Math.max(0, Math.min(height, snapped));
      const visibleHeight = Math.max(0, height - top);
      this._clipContainer.style.left = '0px';
      this._clipContainer.style.top = `${top}px`;
      this._clipContainer.style.width = `${width}px`;
      this._clipContainer.style.height = `${visibleHeight}px`;
      if (this._comparisonContainer) {
        this._comparisonContainer.style.left = '0px';
        this._comparisonContainer.style.top = `${-top}px`;
        this._comparisonContainer.style.width = `${width}px`;
        this._comparisonContainer.style.height = `${height}px`;
      }
    }
  }

  private _getSnappedPosition(): number | null {
    if (!this._bounds) return null;
    const ratio =
      typeof window !== 'undefined' && window.devicePixelRatio
        ? window.devicePixelRatio
        : 1;
    const axis =
      this._state.orientation === 'vertical'
        ? this._bounds.width
        : this._bounds.height;
    const positionPx = (this._state.position / 100) * axis;
    return Math.round(positionPx * ratio) / ratio;
  }

  private _queuePositionUpdate(position: number): void {
    this._rafPendingPosition = position;
    if (this._rafHandle !== null) return;
    this._rafHandle = window.requestAnimationFrame(() => {
      this._rafHandle = null;
      if (this._rafPendingPosition === null) return;
      const pending = this._rafPendingPosition;
      this._rafPendingPosition = null;
      this.setPosition(pending);
    });
  }

  private _flushPositionUpdate(): void {
    if (this._rafHandle !== null) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    if (this._rafPendingPosition !== null) {
      const pending = this._rafPendingPosition;
      this._rafPendingPosition = null;
      this.setPosition(pending);
    }
  }

  /**
   * Creates the main container element for the control.
   *
   * @returns The container element
   */
  private _createContainer(): HTMLElement {
    const container = document.createElement('div');
    container.className = `maplibregl-ctrl maplibregl-ctrl-group swipe-control${
      this._options.className ? ` ${this._options.className}` : ''
    }`;
    this._applyTheme(container);

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'swipe-control-toggle';
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-label', this._options.title);
    toggleBtn.innerHTML = `
      <span class="swipe-control-icon">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="3" width="7" height="18" rx="1"/>
          <rect x="14" y="3" width="7" height="18" rx="1"/>
          <line x1="12" y1="7" x2="12" y2="17"/>
          <polyline points="9 10 12 7 15 10"/>
          <polyline points="9 14 12 17 15 14"/>
        </svg>
      </span>
    `;
    toggleBtn.addEventListener('click', () => this.toggle());

    container.appendChild(toggleBtn);
    return container;
  }

  /**
   * Creates the slider element.
   *
   * @returns The slider element
   */
  private _createSlider(): HTMLElement {
    const slider = document.createElement('div');
    slider.className = `swipe-slider swipe-slider-${this._state.orientation}`;

    const handle = document.createElement('div');
    handle.className = 'swipe-slider-handle';

    // Add arrow icons to handle
    handle.innerHTML = `
      <svg class="swipe-handle-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
        <path d="M8 5l-5 7 5 7v-4h8v4l5-7-5-7v4H8V5z"/>
      </svg>
    `;

    slider.appendChild(handle);
    this._sliderHandle = handle;

    // Assign to instance variable so _updateSliderPosition can access it
    this._slider = slider;

    // Set initial position
    this._updateSliderPosition();

    return slider;
  }

  /**
   * Creates the panel element with header and content areas.
   *
   * @returns The panel element
   */
  private _createPanel(): HTMLElement {
    const panel = document.createElement('div');
    panel.className = 'swipe-control-panel';
    this._applyTheme(panel);
    panel.style.width = `${this._options.panelWidth}px`;
    panel.style.maxHeight = `${this._options.maxHeight}px`;

    // Header
    const header = document.createElement('div');
    header.className = 'swipe-control-header';

    const title = document.createElement('span');
    title.className = 'swipe-control-title';
    title.textContent = this._options.title;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'swipe-control-close';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close panel');
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.collapse());

    header.appendChild(title);
    header.appendChild(closeBtn);

    // Content
    const content = document.createElement('div');
    content.className = 'swipe-control-content';

    // Active toggle switch
    const toggleGroup = this._createActiveToggle();
    content.appendChild(toggleGroup);

    // Divider after toggle
    const toggleDivider = document.createElement('div');
    toggleDivider.className = 'swipe-control-divider';
    content.appendChild(toggleDivider);

    // Orientation selector
    const orientationGroup = this._createOrientationSelector();
    content.appendChild(orientationGroup);

    // Divider
    const divider = document.createElement('div');
    divider.className = 'swipe-control-divider';
    content.appendChild(divider);

    // Left layers selector
    const leftGroup = this._createLayerSelector('left', 'Left Layers');
    content.appendChild(leftGroup);

    // Right layers selector
    const rightGroup = this._createLayerSelector('right', 'Right Layers');
    content.appendChild(rightGroup);

    panel.appendChild(header);
    panel.appendChild(content);

    return panel;
  }

  /**
   * Creates the orientation selector.
   *
   * @returns The orientation selector element
   */
  private _createOrientationSelector(): HTMLElement {
    const group = document.createElement('div');
    group.className = 'swipe-control-group';

    const label = document.createElement('label');
    label.className = 'swipe-control-label';
    label.textContent = 'Orientation';

    const select = document.createElement('select');
    select.className = 'swipe-control-select';
    select.dataset.orientationSelect = 'true';
    select.innerHTML = `
      <option value="vertical" ${this._state.orientation === 'vertical' ? 'selected' : ''}>Vertical (Left/Right)</option>
      <option value="horizontal" ${this._state.orientation === 'horizontal' ? 'selected' : ''}>Horizontal (Top/Bottom)</option>
    `;
    select.addEventListener('change', (e) => {
      this.setOrientation(
        (e.target as HTMLSelectElement).value as SwipeOrientation
      );
    });

    group.appendChild(label);
    group.appendChild(select);
    return group;
  }

  /**
   * Creates a layer selector for left or right side.
   *
   * @param side - 'left' or 'right'
   * @param labelText - The label text
   * @returns The layer selector element
   */
  private _createLayerSelector(
    side: 'left' | 'right',
    labelText: string
  ): HTMLElement {
    const group = document.createElement('div');
    group.className = 'swipe-control-group';
    group.dataset.side = side;

    const label = document.createElement('label');
    label.className = 'swipe-control-label';
    label.textContent = labelText;

    const layerList = document.createElement('div');
    layerList.className = 'swipe-layer-list';
    layerList.dataset.layerList = side;

    // Populate layer checkboxes in top-to-bottom display order
    const layers = this._getDisplayLayers();
    const selectedLayers =
      side === 'left' ? this._state.leftLayers : this._state.rightLayers;

    layers.forEach((layer) => {
      layerList.appendChild(this._createLayerItem(side, layer, selectedLayers));
    });

    group.appendChild(label);
    group.appendChild(layerList);
    return group;
  }

  /**
   * Builds a single layer checkbox row for the panel. Shared by the initial
   * panel render and the live refresh so both produce identical markup,
   * including the grouped basemap label.
   *
   * @param side - 'left' or 'right'
   * @param layer - The layer to render
   * @param selectedLayers - The currently selected layer IDs for this side
   * @returns The layer item element
   */
  private _createLayerItem(
    side: 'left' | 'right',
    layer: LayerInfo,
    selectedLayers: string[]
  ): HTMLElement {
    const item = document.createElement('div');
    item.className = 'swipe-layer-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = `swipe-${side}-${layer.id}`;
    checkbox.dataset.layerId = layer.id;
    checkbox.dataset.side = side;
    checkbox.checked = selectedLayers.includes(layer.id);
    checkbox.addEventListener('change', () => {
      this._handleLayerToggle(side, layer.id, checkbox.checked);
    });

    const itemLabel = document.createElement('label');
    itemLabel.htmlFor = checkbox.id;
    const isBasemap = layer.id === '__basemap__';
    // Display "Basemap" for the grouped basemap entry.
    itemLabel.textContent = isBasemap ? 'Basemap' : layer.id;
    itemLabel.title = isBasemap
      ? 'All basemap layers grouped together'
      : `Type: ${layer.type}, Source: ${layer.source}`;

    item.appendChild(checkbox);
    item.appendChild(itemLabel);
    return item;
  }

  /**
   * Handles layer toggle from the panel checkboxes.
   *
   * @param side - 'left' or 'right'
   * @param layerId - The layer ID
   * @param checked - Whether the checkbox is checked
   */
  private _handleLayerToggle(
    side: 'left' | 'right',
    layerId: string,
    checked: boolean
  ): void {
    const layers =
      side === 'left' ? this._state.leftLayers : this._state.rightLayers;

    if (checked && !layers.includes(layerId)) {
      layers.push(layerId);
    } else if (!checked) {
      const index = layers.indexOf(layerId);
      if (index > -1) layers.splice(index, 1);
    }

    this._updateLayerVisibility();
    this._emit('layerchange');
    this._emit('statechange');
  }

  /**
   * Updates layer checkboxes to reflect current state.
   */
  private _updateLayerCheckboxes(): void {
    if (!this._panel) return;

    const checkboxes = this._panel.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"][data-layer-id]'
    );

    checkboxes.forEach((checkbox) => {
      const layerId = checkbox.dataset.layerId;
      const side = checkbox.dataset.side as 'left' | 'right';
      if (!layerId) return;

      const layers =
        side === 'left' ? this._state.leftLayers : this._state.rightLayers;
      checkbox.checked = layers.includes(layerId);
    });
  }

  /**
   * Refreshes the layer list in the panel when map layers change.
   * Called when styledata events fire to detect new/removed layers.
   */
  private _refreshLayerList(): void {
    if (!this._panel) return;

    const currentLayers = this._getDisplayLayers();
    const currentLayerIds = new Set(currentLayers.map((l) => l.id));

    // Update both left and right layer lists
    (['left', 'right'] as const).forEach((side) => {
      const layerList = this._panel!.querySelector<HTMLElement>(
        `[data-layer-list="${side}"]`
      );
      if (!layerList) return;

      const selectedLayers =
        side === 'left' ? this._state.leftLayers : this._state.rightLayers;

      // Get existing layer IDs in the UI
      const existingCheckboxes = layerList.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"][data-layer-id]'
      );
      const existingLayerIds = new Set<string>();
      existingCheckboxes.forEach((cb) => {
        if (cb.dataset.layerId) {
          existingLayerIds.add(cb.dataset.layerId);
        }
      });

      // Remove checkboxes for layers that no longer exist
      existingCheckboxes.forEach((cb) => {
        const layerId = cb.dataset.layerId;
        if (layerId && !currentLayerIds.has(layerId)) {
          const item = cb.closest('.swipe-layer-item');
          if (item) item.remove();
          // Also remove from selected layers state
          const idx = selectedLayers.indexOf(layerId);
          if (idx > -1) selectedLayers.splice(idx, 1);
        }
      });

      // Add checkboxes for new layers
      currentLayers.forEach((layer) => {
        if (!existingLayerIds.has(layer.id)) {
          layerList.appendChild(
            this._createLayerItem(side, layer, selectedLayers)
          );
        }
      });

      // Reorder existing rows so the list keeps its top-to-bottom display order
      // even when layers were appended above (newly added rows otherwise land at
      // the bottom regardless of their stack position).
      const itemsById = new globalThis.Map<string, HTMLElement>();
      layerList
        .querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"][data-layer-id]'
        )
        .forEach((cb) => {
          const id = cb.dataset.layerId;
          const item = cb.closest<HTMLElement>('.swipe-layer-item');
          if (id && item) itemsById.set(id, item);
        });
      // Move only the rows that are not already where they belong. Re-appending
      // every row would relocate each node on every refresh, and a node moved
      // between mousedown and mouseup never receives a `click`, so on a host
      // whose map fires `styledata` continuously (deck.gl overlays, streaming
      // tiles) the checkboxes stop responding entirely. See opengeos/GeoLibre#2347.
      let expected = layerList.firstElementChild;
      currentLayers.forEach((layer) => {
        const item = itemsById.get(layer.id);
        if (!item) return;
        if (item === expected) {
          expected = item.nextElementSibling;
        } else {
          layerList.insertBefore(item, expected);
        }
      });
    });
  }

  /**
   * Updates the orientation select to reflect current state.
   */
  private _updateOrientationSelect(): void {
    if (!this._panel) return;

    const select = this._panel.querySelector<HTMLSelectElement>(
      'select[data-orientation-select]'
    );
    if (select) {
      select.value = this._state.orientation;
    }
  }

  /**
   * Creates the active toggle switch element.
   *
   * @returns The toggle switch container element
   */
  private _createActiveToggle(): HTMLElement {
    const group = document.createElement('div');
    group.className = 'swipe-control-group swipe-toggle-group';

    const row = document.createElement('div');
    row.className = 'swipe-toggle-switch';
    row.dataset.activeToggle = 'true';

    const label = document.createElement('label');
    label.className = 'swipe-toggle-label';
    label.textContent = 'Swipe Enabled';
    label.htmlFor = 'swipe-active-toggle';

    const switchContainer = document.createElement('label');
    switchContainer.className = 'swipe-toggle-slider';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = 'swipe-active-toggle';
    checkbox.checked = this._state.active;
    checkbox.addEventListener('change', () => {
      this.setActive(checkbox.checked);
    });

    const slider = document.createElement('span');
    slider.className = 'swipe-toggle-track';

    switchContainer.appendChild(checkbox);
    switchContainer.appendChild(slider);

    row.appendChild(label);
    row.appendChild(switchContainer);
    group.appendChild(row);

    return group;
  }

  /**
   * Syncs the active toggle checkbox in the panel with the current state.
   */
  private _updateActiveToggle(): void {
    if (!this._panel) return;

    const checkbox = this._panel.querySelector<HTMLInputElement>(
      '#swipe-active-toggle'
    );
    if (checkbox) {
      checkbox.checked = this._state.active;
    }
  }

  /**
   * Setup event listeners for slider and panel.
   */
  private _setupEventListeners(): void {
    // Slider drag events
    if (this._sliderHandle) {
      this._sliderHandle.addEventListener(
        'mousedown',
        this._onDragStart.bind(this)
      );
      this._sliderHandle.addEventListener(
        'touchstart',
        this._onDragStart.bind(this)
      );
    }

    // Click outside to close (opt-in; otherwise only the × button collapses it)
    if (this._options.closeOnOutsideClick) {
      this._clickOutsideHandler = (e: MouseEvent) => {
        const target = e.target as Node;
        if (
          this._container &&
          this._panel &&
          !this._container.contains(target) &&
          !this._panel.contains(target)
        ) {
          this.collapse();
        }
      };
      document.addEventListener('click', this._clickOutsideHandler);
    }

    // Window resize
    this._resizeHandler = () => {
      this._updateBounds();
      this._updateSliderPosition();
      this._updateClip();
      if (!this._state.collapsed && this._panel) {
        this._updatePanelPosition();
      }
    };
    window.addEventListener('resize', this._resizeHandler);

    // Map resize
    this._mapResizeHandler = () => {
      this._updateBounds();
      this._updateSliderPosition();
      this._updateClip();
      if (this._comparisonMap) {
        this._comparisonMap.resize();
      }
      if (!this._state.collapsed && this._panel) {
        this._updatePanelPosition();
      }
    };
    this._map?.on('resize', this._mapResizeHandler);

    // Sync comparison map with main map
    this._setupMapSync();

    // Listen for layer changes to refresh the layer list
    this._styleDataHandler = () => {
      // Retry the default selection in case layers loaded after the panel was
      // built (it clears the pending flag once applied, so this is a no-op
      // afterwards).
      this._applyDefaultSelectionIfPending();
      this._refreshLayerList();
      this._reapplySidesIfLayersChanged();
    };
    this._map?.on('styledata', this._styleDataHandler);
    // A replaced style can bring back layers under the same ids with their
    // style's own visibility, which the signature alone cannot tell apart from
    // a visibility edit. Forgetting it makes the next `styledata` apply the
    // sides once more.
    this._styleLoadHandler = () => {
      this._appliedLayerSignature = null;
    };
    this._map?.on('style.load', this._styleLoadHandler);

    // Mousemove option
    if (this._options.mousemove && this._mapContainer) {
      this._mouseMoveHandler = this._onMouseMove.bind(this);
      this._mapContainer.addEventListener('mousemove', this._mouseMoveHandler);
    }
  }

  /**
   * Sets up synchronization between main map and comparison map.
   */
  private _setupMapSync(): void {
    if (!this._map || !this._comparisonMap || this._syncMoveHandler) return;

    this._syncMoveHandler = () => {
      if (this._isSyncing || !this._comparisonMap) return;
      this._isSyncing = true;

      this._comparisonMap.jumpTo({
        center: this._map!.getCenter(),
        zoom: this._map!.getZoom(),
        bearing: this._map!.getBearing(),
        pitch: this._map!.getPitch(),
      });

      this._isSyncing = false;
    };

    this._syncMoveEndHandler = () => {
      if (!this._comparisonMap) return;
      this._comparisonMap.jumpTo({
        center: this._map!.getCenter(),
        zoom: this._map!.getZoom(),
        bearing: this._map!.getBearing(),
        pitch: this._map!.getPitch(),
      });
    };

    // Sync on move events
    this._map.on('move', this._syncMoveHandler);
    this._map.on('moveend', this._syncMoveEndHandler);

    // Sync projection changes
    this._projectionChangeHandler = () => {
      if (!this._comparisonMap || !this._map) return;
      const mainProj = this._map.getProjection();
      const compProj = this._comparisonMap.getProjection();
      if (mainProj?.type !== compProj?.type) {
        this._comparisonMap.setProjection(mainProj);
      }
    };
    this._map.on('projectiontransition', this._projectionChangeHandler);
  }

  /**
   * Remove all event listeners.
   */
  private _removeEventListeners(): void {
    if (this._clickOutsideHandler) {
      document.removeEventListener('click', this._clickOutsideHandler);
      this._clickOutsideHandler = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }
    if (this._mapResizeHandler && this._map) {
      this._map.off('resize', this._mapResizeHandler);
      this._mapResizeHandler = null;
    }
    if (this._syncMoveHandler && this._map) {
      this._map.off('move', this._syncMoveHandler);
      this._syncMoveHandler = null;
    }
    if (this._syncMoveEndHandler && this._map) {
      this._map.off('moveend', this._syncMoveEndHandler);
      this._syncMoveEndHandler = null;
    }
    if (this._styleDataHandler && this._map) {
      this._map.off('styledata', this._styleDataHandler);
      this._styleDataHandler = null;
    }
    if (this._styleLoadHandler && this._map) {
      this._map.off('style.load', this._styleLoadHandler);
      this._styleLoadHandler = null;
    }
    if (this._projectionChangeHandler && this._map) {
      this._map.off('projectiontransition', this._projectionChangeHandler);
      this._projectionChangeHandler = null;
    }
    if (this._moveHandler) {
      document.removeEventListener('mousemove', this._moveHandler);
      document.removeEventListener('touchmove', this._moveHandler);
      this._moveHandler = null;
    }
    if (this._endHandler) {
      document.removeEventListener('mouseup', this._endHandler);
      document.removeEventListener('touchend', this._endHandler);
      this._endHandler = null;
    }
    if (this._mouseMoveHandler && this._mapContainer) {
      this._mapContainer.removeEventListener(
        'mousemove',
        this._mouseMoveHandler
      );
      this._mouseMoveHandler = null;
    }
  }

  /**
   * Handles the start of a drag operation.
   *
   * @param e - The mouse or touch event
   */
  private _onDragStart(e: MouseEvent | TouchEvent): void {
    if (!this._state.active) return;
    e.preventDefault();
    this._state.isDragging = true;
    this._slider?.classList.add('dragging');
    this._emit('slidestart');

    this._moveHandler = this._onDragMove.bind(this);
    this._endHandler = this._onDragEnd.bind(this);

    document.addEventListener('mousemove', this._moveHandler);
    document.addEventListener('touchmove', this._moveHandler);
    document.addEventListener('mouseup', this._endHandler);
    document.addEventListener('touchend', this._endHandler);
  }

  /**
   * Handles drag movement.
   *
   * @param e - The mouse or touch event
   */
  private _onDragMove(e: MouseEvent | TouchEvent): void {
    if (!this._state.isDragging || !this._bounds) return;

    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;

    let position: number;
    if (this._state.orientation === 'vertical') {
      position = ((clientX - this._bounds.left) / this._bounds.width) * 100;
    } else {
      position = ((clientY - this._bounds.top) / this._bounds.height) * 100;
    }

    this._queuePositionUpdate(position);
  }

  /**
   * Handles the end of a drag operation.
   */
  private _onDragEnd(): void {
    this._flushPositionUpdate();
    this._state.isDragging = false;
    this._slider?.classList.remove('dragging');
    this._emit('slideend');

    if (this._moveHandler) {
      document.removeEventListener('mousemove', this._moveHandler);
      document.removeEventListener('touchmove', this._moveHandler);
      this._moveHandler = null;
    }
    if (this._endHandler) {
      document.removeEventListener('mouseup', this._endHandler);
      document.removeEventListener('touchend', this._endHandler);
      this._endHandler = null;
    }
  }

  /**
   * Handles mouse move for the mousemove option.
   *
   * @param e - The mouse event
   */
  private _onMouseMove(e: MouseEvent): void {
    if (!this._state.active || this._state.isDragging || !this._bounds) return;

    let position: number;
    if (this._state.orientation === 'vertical') {
      position = ((e.clientX - this._bounds.left) / this._bounds.width) * 100;
    } else {
      position = ((e.clientY - this._bounds.top) / this._bounds.height) * 100;
    }

    this._queuePositionUpdate(position);
  }

  /**
   * Updates the bounds based on the map container.
   */
  private _updateBounds(): void {
    if (this._mapContainer) {
      this._bounds = this._mapContainer.getBoundingClientRect();
    }
  }

  /**
   * Updates the slider position based on the current state.
   */
  private _updateSliderPosition(): void {
    if (!this._slider) return;

    const snapped = this._getSnappedPosition();
    if (this._state.orientation === 'vertical') {
      this._slider.style.left =
        snapped !== null ? `${snapped}px` : `${this._state.position}%`;
      // top is set via CSS class, don't override inline
    } else {
      this._slider.style.top =
        snapped !== null ? `${snapped}px` : `${this._state.position}%`;
      // left is set via CSS class, don't override inline
    }
  }

  /**
   * Updates the slider orientation.
   */
  private _updateSliderOrientation(): void {
    if (!this._slider) return;
    this._slider.className = `swipe-slider swipe-slider-${this._state.orientation}`;
    // Clear inline styles from previous orientation before applying new position
    if (this._state.orientation === 'vertical') {
      this._slider.style.top = '';
    } else {
      this._slider.style.left = '';
    }
    this._updateSliderPosition();
  }

  /**
   * Detects which corner the control is positioned in.
   *
   * @returns The position
   */
  private _getControlPosition():
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right' {
    const parent = this._container?.parentElement;
    if (!parent) return 'top-right';

    if (parent.classList.contains('maplibregl-ctrl-top-left')) return 'top-left';
    if (parent.classList.contains('maplibregl-ctrl-top-right'))
      return 'top-right';
    if (parent.classList.contains('maplibregl-ctrl-bottom-left'))
      return 'bottom-left';
    if (parent.classList.contains('maplibregl-ctrl-bottom-right'))
      return 'bottom-right';

    return 'top-right';
  }

  /**
   * Updates the panel position based on button location and control corner.
   */
  private _updatePanelPosition(): void {
    if (!this._container || !this._panel || !this._mapContainer) return;

    const button = this._container.querySelector('.swipe-control-toggle');
    if (!button) return;

    const buttonRect = button.getBoundingClientRect();
    const mapRect = this._mapContainer.getBoundingClientRect();
    const position = this._getControlPosition();

    const buttonTop = buttonRect.top - mapRect.top;
    const buttonBottom = mapRect.bottom - buttonRect.bottom;
    const buttonLeft = buttonRect.left - mapRect.left;
    const buttonRight = mapRect.right - buttonRect.right;

    const panelGap = 5;

    // Reset all positioning
    this._panel.style.top = '';
    this._panel.style.bottom = '';
    this._panel.style.left = '';
    this._panel.style.right = '';

    switch (position) {
      case 'top-left':
        this._panel.style.top = `${buttonTop + buttonRect.height + panelGap}px`;
        this._panel.style.left = `${buttonLeft}px`;
        break;

      case 'top-right':
        this._panel.style.top = `${buttonTop + buttonRect.height + panelGap}px`;
        this._panel.style.right = `${buttonRight}px`;
        break;

      case 'bottom-left':
        this._panel.style.bottom = `${buttonBottom + buttonRect.height + panelGap}px`;
        this._panel.style.left = `${buttonLeft}px`;
        break;

      case 'bottom-right':
        this._panel.style.bottom = `${buttonBottom + buttonRect.height + panelGap}px`;
        this._panel.style.right = `${buttonRight}px`;
        break;
    }

    this._updatePanelMaxHeight(position, mapRect, buttonRect, panelGap);
  }

  /**
   * Sizes the panel to the vertical space available within the map container,
   * bounded by the configured `maxHeight`. This lets the panel grow to use the
   * available screen space instead of being clamped to a small fixed height,
   * while still shrinking to fit on short maps so it never overflows.
   *
   * @param position - The corner the control is anchored to
   * @param mapRect - The map container bounds
   * @param buttonRect - The toggle button bounds
   * @param panelGap - The gap between the button and the panel
   */
  private _updatePanelMaxHeight(
    position: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
    mapRect: DOMRect,
    buttonRect: DOMRect,
    panelGap: number
  ): void {
    if (!this._panel) return;

    const buttonTop = buttonRect.top - mapRect.top;
    const buttonBottom = mapRect.bottom - buttonRect.bottom;
    const anchorOffset =
      position === 'top-left' || position === 'top-right'
        ? buttonTop + buttonRect.height + panelGap
        : buttonBottom + buttonRect.height + panelGap;

    // Space from the panel's anchored edge to the opposite map edge, less a
    // small margin so the panel does not touch the map border.
    const available = mapRect.height - anchorOffset - panelGap;
    const minHeight = 160;
    const capped = Math.max(
      minHeight,
      Math.min(this._options.maxHeight, Math.floor(available))
    );
    this._panel.style.maxHeight = `${capped}px`;
  }

  getPanelElement(): HTMLElement | null {
    return this._panel ?? null;
  }
}
