import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  OnDestroy,
  signal,
  ViewChild,
} from '@angular/core';
import { MudService } from '@webmud3/frontend/core/mud/services/mud.service';
import { DebugSettingsService } from '@webmud3/frontend/features/debug/debug-settings.service';
import {
  ClickAction,
  MudScreenReaderAnnouncer,
  MxpChoiceMenuService,
  MxpClickableService,
  MxpElementService,
  MxpStreamFilter,
  MxpTagRouter,
  SelectionModeService,
  SpeechPacingService,
  StreamSegment,
  TerminalThemeDefinition,
  TerminalThemeService,
} from '@webmud3/frontend/features/terminal';
import { OutputJumpService } from '@webmud3/frontend/features/terminal/output-jump.service';
import { OutputVerbosityService } from '@webmud3/frontend/features/terminal-ez/output-verbosity.service';
import { PerfHudService } from '@webmud3/frontend/features/terminal-ez/perf-hud.service';
import {
  SoundPlayerService as TriggerSoundPlayerService,
  TriggerEngineService,
} from '@webmud3/frontend/features/triggers';
import { OutputHistoryService } from '@webmud3/frontend/shared/services/output-history.service';
import { namespacedStorage } from '@webmud3/frontend/shared/utils/storage-namespace';
import { FitAddon } from '@xterm/addon-fit';
import { ISearchOptions, SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import { IDisposable, Terminal } from '@xterm/xterm';
import { Subscription } from 'rxjs';
import { pairwise } from 'rxjs/operators';

/**
 * Read-only xterm output panel for the EZ-Shell (`/ez`).
 *
 * The whole reason `/ez` exists is to dodge the Mac-Safari freezes caused by
 * the xterm helper-textarea. To make that dodge effective we open xterm with
 * `disableStdin: true` and never register an `onData` handler — the terminal
 * becomes a pure display surface. Input is handled by `EzInputComponent`.
 *
 * Output pipeline (feature parity with the classic shell):
 *   1. Server chunk arrives via `MudService.mudOutput$`.
 *   2. `MxpStreamFilter` splits the chunk into text / clickable segments
 *      and routes MXP tags to `MxpTagRouter` (entity / stat / element
 *      updates flow into the shared root-singleton services).
 *   3. For each text segment, `TriggerEngineService.processChunk` produces
 *      the ANSI-highlighted output text plus any sounds the user's triggers
 *      asked for; sounds go through `triggerSoundPlayer.play(...)`.
 *   4. Clickable segments (room exits, ircontent, send-href etc.) are
 *      written as OSC 8 hyperlinks; xterm's `linkHandler` dispatches
 *      clicks back to `handleMxpHyperlinkClick`, which resolves the id
 *      via `MxpClickableService`, optionally opens the choice menu when
 *      multiple commands are bound to the same href, and finally sends
 *      the selected command via `mudService.sendMessage`.
 *   5. The MXP-cleaned aggregate is announced via the screen reader and
 *      appended to the SR history region (H-key navigation).
 *
 * Output jump (Ctrl+End / Cmd+End, footer button "Sprung zum Ende"):
 *   `OutputJumpService.jump$` triggers `terminal.scrollToBottom()` and
 *   drains the SR queue via `stopAnnouncements()`. The SR history is
 *   intentionally left intact so the user can still navigate backwards
 *   with the H key after a jump.
 */
@Component({
  selector: 'app-ez-output',
  standalone: true,
  templateUrl: './ez-output.component.html',
  styleUrls: ['./ez-output.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EzOutputComponent implements AfterViewInit, OnDestroy {
  private readonly mudService = inject(MudService);
  private readonly terminalThemes = inject(TerminalThemeService);
  private readonly debugSettings = inject(DebugSettingsService);
  private readonly outputHistory = inject(OutputHistoryService);
  protected readonly perfHud = inject(PerfHudService);
  private readonly verbosity = inject(OutputVerbosityService);
  private readonly speechPacing = inject(SpeechPacingService);
  private readonly mxpRouter = inject(MxpTagRouter);
  private readonly mxpClickables = inject(MxpClickableService);
  private readonly mxpElements = inject(MxpElementService);
  private readonly mxpChoiceMenu = inject(MxpChoiceMenuService);
  private readonly triggerEngine = inject(TriggerEngineService);
  private readonly triggerSoundPlayer = inject(TriggerSoundPlayerService);
  private readonly outputJump = inject(OutputJumpService);
  // Public so the template can read the active state + marker positions for
  // the touch-friendly two-tap-then-drag range selection. The footer button
  // (shared CharFooterComponent) arms the mode via this same root-singleton.
  public readonly selectionMode = inject(SelectionModeService);

  @ViewChild('terminalRef', { static: true })
  private readonly terminalRef!: ElementRef<HTMLDivElement>;

  @ViewChild('tailTerminalRef', { static: true })
  private readonly tailTerminalRef!: ElementRef<HTMLDivElement>;

  @ViewChild('splitRef', { static: true })
  private readonly splitRef!: ElementRef<HTMLDivElement>;

  @ViewChild('searchInputRef')
  private readonly searchInputRef?: ElementRef<HTMLInputElement>;

  @ViewChild('liveRegionRef', { static: true })
  private readonly liveRegionRef!: ElementRef<HTMLDivElement>;

  @ViewChild('historyRegionRef', { static: true })
  private readonly historyRegionRef!: ElementRef<HTMLElement>;

  @ViewChild('startupRegionRef', { static: true })
  private readonly startupRegionRef!: ElementRef<HTMLDivElement>;

  private terminal!: Terminal;
  private readonly fitAddon = new FitAddon();
  private screenReader?: MudScreenReaderAnnouncer;

  // --- Full-text search (Idee 3, /ez only) -----------------------------------
  // Searches the MAIN terminal's scrollback buffer via the xterm SearchAddon.
  // Jumping to a match scrolls the main terminal up to it; thanks to the
  // live-tail (Idee 2) the newest output then stays visible in the bottom pane
  // while the match is shown above. Search is display-only and never touches
  // the MUD or the screen-reader transcript (only the result count is spoken).
  private readonly searchAddon = new SearchAddon();
  protected readonly searchOpen = signal(false);
  protected readonly searchCaseSensitive = signal(false);
  protected readonly searchRegex = signal(false);
  // resultIndex is 0-based (-1 = no active match); resultCount is the total.
  protected readonly searchResult = signal<{ index: number; count: number }>({
    index: -1,
    count: 0,
  });
  /** Visible "3/12" style counter. */
  protected readonly searchCountLabel = computed(() => {
    const { index, count } = this.searchResult();
    if (count <= 0) return '0/0';
    return `${index + 1}/${count}`;
  });
  /** Verbose label for the screen reader (announced via aria-live). */
  protected readonly searchSrLabel = computed(() => {
    const { index, count } = this.searchResult();
    if (count <= 0) return 'Keine Treffer';
    return `Treffer ${index + 1} von ${count}`;
  });

  // --- Live-tail (Idee 2) ----------------------------------------------------
  // A second, display-only xterm stacked below the main one. It mirrors the
  // same output stream and always stays scrolled to the bottom, so the newest
  // output remains visible while the user scrolls the MAIN terminal back
  // through history. It owns no input, sends no NAWS (only the main terminal
  // reports dimensions) and is never announced to screen readers — it's a pure
  // visual mirror.
  private tailTerminal!: Terminal;
  private readonly tailFitAddon = new FitAddon();
  /** True while the main terminal is scrolled up off the bottom. */
  protected readonly tailVisible = signal(false);

  // --- On-screen performance HUD ---------------------------------------------
  // The console is unreachable on iPad, so slow-chunk diagnostics are mirrored
  // into a small on-screen overlay. Enabled via `?perf=1` or the shell's
  // "Performance-Anzeige" menu toggle; the flag lives in PerfHudService
  // (injected above as `perfHud`).
  /** Which renderer each terminal actually ended up with (webgl vs DOM). */
  protected readonly perfRendererMain = signal<'webgl' | 'dom'>('dom');
  protected readonly perfRendererTail = signal<'webgl' | 'dom'>('dom');
  /** Duration of the most recent (sampled) chunk and the worst seen (ms). */
  protected readonly perfLastMs = signal(0);
  protected readonly perfMaxMs = signal(0);
  /** Throttles the HUD live refresh to ~2x/sec (see recordChunkPerf). */
  private lastHudRefreshAt = 0;
  /** Stage attribution of the worst chunk so far (which step ate the time). */
  protected readonly perfMaxBreakdown = signal('');
  /**
   * Worst observed xterm flush latency (ms): the time from queuing a chunk's
   * writes to xterm's write-callback firing. This captures the ASYNC render
   * cost that our synchronous stage timers miss — if this spikes while the
   * stage breakdown stays ~0, the stall is xterm's rendering, not our code.
   */
  protected readonly perfFlushMs = signal(0);
  /** Sizes of the growing structures captured at the last slow chunk. */
  protected readonly perfMainLines = signal(0);
  protected readonly perfSrNodes = signal(0);
  /**
   * Human-readable diagnostic sentence. Used both as the visible HUD text and
   * as the screen-reader label, and copied to the clipboard so a blind tester
   * can paste the numbers back to us instead of transcribing them by ear.
   */
  protected readonly perfReport = computed(
    () =>
      `Renderer ${this.perfRendererMain()}/${this.perfRendererTail()}, ` +
      `letzter Chunk ${this.perfLastMs()} ms, ` +
      `Maximum ${this.perfMaxMs()} ms, ` +
      `xterm-Flush max ${this.perfFlushMs()} ms, ` +
      `Puffer ${this.perfMainLines()} Zeilen, ` +
      `Screenreader-Region ${this.perfSrNodes()} Knoten, ` +
      `Live-Tail ${this.tailVisible() ? 'an' : 'aus'}` +
      (this.perfMaxBreakdown()
        ? `. Schlimmster Chunk: ${this.perfMaxBreakdown()}`
        : ''),
  );
  /** Height share of the tail pane (0..1), drag-adjustable and persisted. */
  protected readonly tailFraction = signal(0.34);
  private readonly TAIL_FRACTION_STORAGE = 'webmud3-ez-tail-fraction';
  private readonly TAIL_MIN = 0.15;
  private readonly TAIL_MAX = 0.6;
  // Recent output (ANSI strings) retained so the live-tail can be seeded the
  // moment it becomes visible. We stop feeding the HIDDEN tail to spare the
  // main thread (writing every chunk to a second xterm doubled the work and
  // froze Safari + VoiceOver), so without this the tail would appear stale.
  private readonly tailSeedBuffer: string[] = [];
  private readonly TAIL_SEED_MAX = 800;
  // Main-terminal scrollback. Normal use keeps a moderate buffer for the
  // full-text search; the 'quiet' (VoiceOver) level uses a much smaller one
  // because a screen-reader user reads via the SR regions + persistent backlog,
  // not the visual buffer/search — and a large WebGL buffer is the memory whose
  // GC pauses froze the main thread (~800 ms once it filled). See
  // applyRenderProfile.
  private readonly MAIN_SCROLLBACK = 2500;
  private readonly QUIET_SCROLLBACK = 800;
  // Coalesces multiple refit requests (rapid scroll / splitter drag) into one
  // fit per animation frame.
  private pendingRefit = false;

  // Per-shell filter instance: the EZ shell and the Classic shell each
  // need their own state because xterm chunk boundaries (and therefore
  // pending-tag / pending-CSI buffers) are not shared. The tag callback
  // routes through the root-singleton MxpTagRouter so entity / stat
  // updates land in the same shared services regardless of which shell
  // produced them.
  private readonly mxpFilter = new MxpStreamFilter((raw) =>
    this.mxpRouter.handle(raw),
  );

  // Snapshot of the current LINEMODE-edit bit. Updated from `linemode$`
  // below; used by `sendClickCommand` to decide whether a trailing `\r`
  // is required when the server has switched the session to char-mode.
  private isEditMode = true;

  private subscriptions = new Subscription();
  private resizeListener?: () => void;
  private keydownListener?: (event: KeyboardEvent) => void;

  // One-time startup announcement. iOS VoiceOver reads the FIRST polite
  // update at page load unreliably (region not yet registered as "live",
  // and/or VO is busy reading the auto-focused input's label). A fixed
  // short delay turned out to be pure luck and also clipped the burst: the
  // post-login "du warst zuletzt …" block + the initial room description
  // arrive over several chunks and ran past a fixed window. So instead we
  // BUFFER the whole burst and flush it ONCE — when the output goes quiet
  // (debounce = the server finished the block incl. prompt and is waiting
  // for input), or at the latest after a hard cap. The flush goes through
  // the assertive startup region (`#startupRegionRef`) — the exact mechanism
  // (assertive + role=status + replace) that announces reliably for the
  // EzInput mode-announcer. After the flush everything is immediate + polite
  // (classic). Re-armed on the login transition (see showEcho$).
  private srPrimed = false;
  private srPrimeBuffer = '';
  // Fires once output has been quiet for long enough → the burst is complete,
  // flush it. Reset on every buffered chunk so a multi-chunk burst keeps
  // accumulating until the server actually pauses. The delay depends on the
  // phase (see scheduleStartupSettle):
  //  - Page-load (mount): prompt-aware. The welcome banner ends with the name
  //    prompt and the server then waits for the user to type their name, so a
  //    prompt = "done" → flush quickly (SR_SETTLE_PROMPT_MS); a complete line
  //    means more may follow → wait a bit (SR_SETTLE_LINE_MS).
  //  - Login: a UNIFORM, generous quiet window that ignores prompts. Here the
  //    server sends the block in several parts separated by intermediate
  //    prompts WITHOUT waiting for input ("du warst zuletzt …" → room →
  //    prompt → "erwartete Spieler …" → prompt), so a prompt is NOT a "done"
  //    marker. We only flush once it is genuinely quiet, so the entire login
  //    block lands in one announcement and nothing arrives afterwards to
  //    overtake VoiceOver mid-read (observed: the "klatsche" line overtook a
  //    too-early flush).
  private srSettleTimer?: number;
  private readonly SR_SETTLE_PROMPT_MS = 500;
  private readonly SR_SETTLE_LINE_MS = 1800;
  private readonly SR_SETTLE_LOGIN_MS = 2500;
  // Hard cap: if the server never pauses (continuous stream), flush anyway
  // and fall back to the polite path so we don't buffer forever.
  private srMaxTimer?: number;
  private readonly SR_MAX_MS = 10000;
  // Which region the buffered burst is flushed through.
  //  - Page-load (pre-login banner): assertive `#startupRegionRef`. At mount
  //    there is no competing focus change, and the polite region is swallowed
  //    by VoiceOver before it is registered as live — assertive wins.
  //  - Login transition: POLITE (classic append). Right after the password is
  //    submitted the input `@switch` swaps the password <input> for the
  //    default <textarea>; focus moves and VoiceOver reads the new field's
  //    label, which preempts an assertive announcement (observed: the
  //    post-login "du warst zuletzt …" block + room were lost, while the
  //    later polite "erwartete Spieler …" line was heard). Buffering until the
  //    burst settles already defers the flush past that focus change, so a
  //    polite append is heard reliably — same channel that works in normal
  //    play.
  private srFlushAssertive = true;

  // --- Touch range-selection (two-tap-then-drag) -----------------------------
  // Ported 1:1 from MudClientComponent so `/ez` has the same tablet-friendly
  // selection UX. Classic stays untouched, so the logic is duplicated here on
  // purpose rather than refactored into a shared helper.
  private selectionTapHandler?: (event: PointerEvent) => void;
  private viewportScrollElement?: HTMLElement;
  private viewportScrollHandler?: () => void;
  private readonly terminalDisposables: IDisposable[] = [];

  // Bumped on every event that can move the on-screen marker positions
  // (scroll, resize). The marker-position computeds read it so they
  // re-evaluate without wiring every event into the signal graph by hand.
  private readonly markerInvalidator = signal(0);

  /**
   * Pixel coordinates (relative to the terminal container) for the start
   * marker, or `null` when inactive / scrolled out of the viewport.
   */
  public readonly xtermStartMarkerPos = computed<{
    x: number;
    y: number;
  } | null>(() => {
    this.markerInvalidator();
    const anchor = this.selectionMode.anchor();
    if (anchor === null || anchor.target !== 'xterm') return null;
    return this.xtermBufferPosToPixel(
      anchor.data as { col: number; row: number },
    );
  });

  /** Same as `xtermStartMarkerPos` for the end marker. */
  public readonly xtermEndMarkerPos = computed<{
    x: number;
    y: number;
  } | null>(() => {
    this.markerInvalidator();
    const end = this.selectionMode.end();
    if (end === null || end.target !== 'xterm') return null;
    return this.xtermBufferPosToPixel(end.data as { col: number; row: number });
  });

  constructor() {
    // Re-apply the visual render profile whenever the verbosity level changes
    // (the 'quiet'/VoiceOver level lowers xterm's per-frame render cost — see
    // applyRenderProfile). Runs once on init (terminals not built yet → no-op)
    // and on every later toggle from the footer menu.
    effect(() => {
      this.verbosity.level();
      this.applyRenderProfile();
    });
  }

  ngAfterViewInit(): void {
    const initialTheme = this.terminalThemes.theme;

    this.terminal = new Terminal({
      fontFamily: 'JetBrainsMono, monospace',
      disableStdin: true,
      screenReaderMode: false,
      // Required for the SearchAddon's match highlighting: it uses
      // terminal.registerDecoration(), which is gated behind allowProposedApi.
      // Without this the decoration call throws and the search silently does
      // nothing.
      allowProposedApi: true,
      // Scrollback for the full-text search (Idee 3) — the SearchAddon can only
      // find what's still in buffer. Kept moderate (not huge): a large WebGL
      // buffer is real memory and the resulting GC pauses froze the main thread
      // on Safari + VoiceOver. applyRenderProfile() drops this further in the
      // quiet level, where the visual buffer isn't needed.
      scrollback: this.MAIN_SCROLLBACK,
      theme: initialTheme.theme,
      minimumContrastRatio: initialTheme.minimumContrastRatio,
      // OSC 8 hyperlink click routing. `allowNonHttpProtocols: true` is
      // required because our scheme is `mxp:` — without it xterm silently
      // blocks the click for security.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, text) => {
          this.handleMxpHyperlinkClick(text, event);
        },
      },
    });

    this.terminal.open(this.terminalRef.nativeElement);
    this.hideHelperTextarea(this.terminalRef.nativeElement);
    this.perfRendererMain.set(
      this.tryLoadWebgl(this.terminal, () => this.perfRendererMain.set('dom'))
        ? 'webgl'
        : 'dom',
    );
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(this.searchAddon);
    // Keep the visible match counter / SR label in sync with the addon.
    this.terminalDisposables.push(
      this.searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
        this.searchResult.set({ index: resultIndex, count: resultCount });
      }),
    );

    try {
      this.fitAddon.fit();
    } catch {
      // Initial fit can throw if the host is hidden — re-fits happen on resize.
    }

    // Live-tail terminal (Idee 2). Same look as the main terminal but with no
    // input, no link handler (clickable exits are written as plain text here so
    // OSC 8 IDs aren't registered twice) and a bounded scrollback — it only
    // ever needs to show the newest lines. Opened into a zero-height container;
    // it's fitted the moment it becomes visible (see refitPanes).
    this.tailTerminal = new Terminal({
      fontFamily: 'JetBrainsMono, monospace',
      disableStdin: true,
      screenReaderMode: false,
      scrollback: 500,
      theme: initialTheme.theme,
      minimumContrastRatio: initialTheme.minimumContrastRatio,
    });
    this.tailTerminal.open(this.tailTerminalRef.nativeElement);
    this.hideHelperTextarea(this.tailTerminalRef.nativeElement);
    this.perfRendererTail.set(
      this.tryLoadWebgl(this.tailTerminal, () =>
        this.perfRendererTail.set('dom'),
      )
        ? 'webgl'
        : 'dom',
    );
    this.tailTerminal.loadAddon(this.tailFitAddon);

    // Apply the verbosity-dependent render profile now that both terminals
    // exist (the constructor effect ran before they were built). This lowers
    // visual render cost if 'quiet' is already the persisted level.
    this.applyRenderProfile();

    // Restore the persisted tail height share, if any.
    const savedFraction = namespacedStorage.get(this.TAIL_FRACTION_STORAGE);
    if (savedFraction !== null) {
      const f = Number(savedFraction);
      if (Number.isFinite(f)) {
        this.tailFraction.set(this.clampFraction(f));
      }
    }

    // Touch range-selection: capture-phase tap handler + invalidate the
    // marker overlay positions whenever the buffer scrolls / resizes.
    this.setupSelectionTapHandler(this.terminalRef.nativeElement);

    this.viewportScrollElement =
      this.terminalRef.nativeElement.querySelector<HTMLElement>(
        '.xterm-viewport',
      ) ?? undefined;
    if (this.viewportScrollElement) {
      this.viewportScrollHandler = () => {
        this.markerInvalidator.update((n) => n + 1);
        this.updateTailVisibility();
      };
      this.viewportScrollElement.addEventListener(
        'scroll',
        this.viewportScrollHandler,
        { passive: true },
      );
    }

    this.terminalDisposables.push(
      this.terminal.onScroll(() => {
        this.markerInvalidator.update((n) => n + 1);
        this.updateTailVisibility();
      }),
      this.terminal.onResize(() => this.markerInvalidator.update((n) => n + 1)),
    );

    // Wie in der Classic-Shell: Append-Strategie, keine separate
    // Input-Region (das native <textarea>/<input> liest der Screenreader des
    // Systems direkt). EZ-spezifisch sind nur die beiden letzten Parameter —
    // die wählbare Vorlese-Ausführlichkeit und die Sprech-Uhr für
    // „Ausreden lassen".
    this.screenReader = new MudScreenReaderAnnouncer(
      this.liveRegionRef.nativeElement,
      this.historyRegionRef.nativeElement,
      () => this.debugSettings.screenReaderLogging,
      undefined, // EZ has no separate input region (native textarea is read)
      () => this.verbosity.level(),
      // „Ausreden lassen" — nur EZ. Solange der Schalter aus ist (Default),
      // reicht die Warteschlange synchron durch und nichts ändert sich.
      this.speechPacing,
    );

    // Start the one-time startup window (see field comment). When it
    // elapses, force the buffered startup text through the assertive startup
    // region, then switch to immediate polite announcements (classic). The
    // same window is re-armed on the login transition (see showEcho$ below).
    this.rearmStartupPriming(true);

    // Live theme updates: the initial theme above is only a snapshot. When
    // the user picks a different colour scheme via the footer menu, the
    // TerminalThemeService emits on theme$ — we apply both `theme` and
    // `minimumContrastRatio` to the live xterm options. Without this the
    // EZ terminal kept whatever theme was active at mount time, and a
    // half-applied switch (background updated, foreground not) happened
    // because only one of the two options was ever set.
    this.subscriptions.add(
      this.terminalThemes.theme$.subscribe((def) => this.applyTheme(def)),
    );

    this.subscriptions.add(
      this.mudService.mudOutput$.subscribe(({ data }) => {
        this.transformAndWrite(data);
      }),
    );

    // Reset the MXP filter on (re)connect so a stale partial tag from a
    // previous session doesn't linger across a reconnect and confuse the
    // next chunk.
    //
    // We deliberately do NOT call `screenReader.markSessionStart()` here.
    // markSessionStart drains the announcement queue (stopAnnouncements)
    // and wipes the history region — and the MUD's pre-login welcome
    // banner arrives interleaved with the `mudConnect$` event, so calling
    // it would cut off / clear the banner announcement before VoiceOver
    // reads it (observed on iPad). MudClient never calls markSessionStart
    // either and announces the banner fine. The session-gating it provides
    // is moot here anyway: `announce()` is always invoked with the default
    // `Date.now()` timestamp, and the restored backlog goes through
    // `terminal.write` without `announce` (see loadHistoryIfAvailable), so
    // old output is never spoken regardless.
    this.subscriptions.add(
      this.mudService.mudConnect$.subscribe(() => {
        this.mxpFilter.reset();
      }),
    );

    // Belt-and-braces: also reset on every disconnect edge, mirroring
    // MudClient's behaviour. Catches the case where the user is dropped
    // mid-tag and the next connection re-opens before mudConnect$ fires.
    this.subscriptions.add(
      this.mudService.connectedToMud$.subscribe((connected) => {
        if (!connected) {
          this.mxpFilter.reset();
        }
      }),
    );

    // Visible + audible notice on real disconnects only (true → false).
    // pairwise() suppresses the initial `false` emission from the
    // BehaviorSubject before the first connection has been established.
    // Without this an EZ shell opened before the socket connected would
    // immediately announce "Verbindung getrennt", which is wrong.
    this.subscriptions.add(
      this.mudService.connectedToMud$
        .pipe(pairwise())
        .subscribe(([prev, next]) => {
          if (prev && !next) {
            this.writeLocalNotice('[Verbindung getrennt]');
          }
        }),
    );

    // Track the linemode edit-bit so `sendClickCommand` can decide whether
    // it has to ship its own `\r` (server in char-mode swallows the auto-
    // Enter that the backend normally appends).
    this.subscriptions.add(
      this.mudService.linemode$.subscribe((state) => {
        this.isEditMode = state.edit;
      }),
    );

    // Note: the post-login block is buffered via primeForLogin(), which the
    // shell calls on password submit — NOT via a TELNET ECHO edge. On at least
    // one MUD the server sends the whole "du warst zuletzt eingeloggt …" block
    // + room BEFORE re-enabling echo, so an echo-edge trigger fires too late
    // and misses it; an unguarded one could also re-arm during normal play and
    // make VoiceOver interrupt gameplay. The user's password submit is the
    // reliable early signal.

    // Wire the "jump to current output" trigger (footer button +
    // Ctrl+End / Cmd+End shortcut) to xterm scrolling and SR queue
    // draining. The SR history region is left untouched on purpose so
    // the user can still walk old output via the H key.
    this.subscriptions.add(
      this.outputJump.jump$.subscribe(() => this.jumpToCurrentOutput()),
    );

    // Window-level keyboard shortcut. xterm's attachCustomKeyEventHandler
    // would be useless here because disableStdin=true means xterm never
    // owns the focus in EZ mode; the user's actual focus lives in the
    // native <textarea> below. A `keydown` listener at the window level
    // catches the shortcut wherever the focus is.
    this.keydownListener = (event) => this.handleGlobalKeydown(event);
    window.addEventListener('keydown', this.keydownListener);

    this.resizeListener = () => {
      // Re-fit both panes (tail only when visible) and recompute the marker
      // overlays — a resize moves every cell.
      this.refitPanes();
    };
    window.addEventListener('resize', this.resizeListener);

    // Re-inject any persisted backlog (e.g. the user navigated here from
    // `/` after a long Classic session). Must run AFTER subscribing to
    // mudOutput$ so that any chunk that arrives while we're walking the
    // localStorage entries still lands in the terminal — but BEFORE the
    // user can type, so the prompt the MUD sends after the existing
    // backlog appears on a fresh line.
    this.loadHistoryIfAvailable();
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    if (this.resizeListener) {
      window.removeEventListener('resize', this.resizeListener);
    }
    if (this.keydownListener) {
      window.removeEventListener('keydown', this.keydownListener);
    }
    if (this.selectionTapHandler && this.terminalRef?.nativeElement) {
      this.terminalRef.nativeElement.removeEventListener(
        'pointerdown',
        this.selectionTapHandler,
        { capture: true },
      );
    }
    if (this.viewportScrollElement && this.viewportScrollHandler) {
      this.viewportScrollElement.removeEventListener(
        'scroll',
        this.viewportScrollHandler,
      );
    }
    for (const d of this.terminalDisposables) {
      d.dispose();
    }
    this.clearStartupTimers();
    this.searchAddon.dispose();
    this.screenReader?.dispose();
    this.terminal?.dispose();
    this.tailTerminal?.dispose();
  }

  /**
   * Writes a locally-echoed user line into the terminal so the user sees
   * what they just sent. Mirrors `MudClientComponent.onMobileInputCommit`:
   * append CRLF so the next server output starts on a fresh line, and feed
   * the line into the screen-reader history so AT keeps the verbatim
   * transcript.
   *
   * The shell calls this only for `mode === 'default'` submissions —
   * passwords and editor lines are not echoed (passwords for obvious
   * reasons; editor lines because the server echoes them itself).
   */
  /**
   * Starts the assertive-startup buffering for the post-login block. Called by
   * the shell the moment the user submits their password — i.e. BEFORE the
   * server's response arrives. This is deliberately not driven by the TELNET
   * ECHO edge: on at least one MUD the server sends the whole "du warst zuletzt
   * eingeloggt …" block + room description FIRST and only re-enables echo
   * afterwards, so an echo-edge trigger fires too late and misses the block.
   * Triggering on the user's own password submit captures everything from the
   * login attempt onward. Flushes polite (see srFlushAssertive) once the burst
   * settles, so the whole login output lands in one uninterrupted announcement.
   */
  public primeForLogin(): void {
    this.rearmStartupPriming(false);
  }

  /**
   * Die Shell meldet einen abgeschickten Befehl: bei „Ausreden lassen" den
   * Rückstau verwerfen und die Sprech-Uhr freigeben, damit die Antwort auf den
   * neuen Befehl sofort gelesen wird (siehe
   * `MudScreenReaderAnnouncer.releaseSpeech`). Ohne Häkchen ein No-Op.
   */
  public releaseSpeechForCommand(): void {
    this.screenReader?.releaseSpeech();
  }

  public writeLocalEcho(line: string): void {
    if (!this.terminal) return;
    this.terminal.write(`${line}\r\n`);
    this.writeTail(`${line}\r\n`);
    this.screenReader?.appendToHistory(`${line}\n`);
  }

  /**
   * Re-injects the persisted MUD-output backlog into a freshly mounted
   * EZ terminal. Used when the user navigated here from `/` and the
   * Classic shell tore down its terminal — the SocketsService persists
   * every chunk into `OutputHistoryService` regardless of which shell
   * is active, so we always have something to restore.
   *
   * Important details (kept in sync with
   * `MudClientComponent.loadHistoryIfAvailable`):
   *
   *  - Uses a **fresh** `MxpStreamFilter` with NO tag callback so MXP
   *    tag side-effects (entity / stat / element registration, click
   *    region IDs) don't fire a second time. The live filter already
   *    populated those singletons during the original session.
   *  - Writes only via `terminal.write` — no `screenReader.announce`,
   *    no `appendToHistory`. The restored content is visible in xterm
   *    but is NOT replayed audibly: AT users would otherwise be flooded
   *    with hours of old output every time they switch shells.
   *  - Clickable segments are written as plain text (no OSC 8 wrapping).
   *    Scrollback exits should not be clickable: a click on a stale
   *    exit in the old buffer could move the player out of the current
   *    room.
   */
  private loadHistoryIfAvailable(): void {
    const entries = this.outputHistory.loadEntries();
    if (entries.length === 0) {
      return;
    }

    const restoreFilter = new MxpStreamFilter();

    for (const entry of entries) {
      if (entry.type === 'input') {
        this.terminal.write(entry.data);
        this.writeTail(entry.data);
        continue;
      }
      const segments = restoreFilter.processToSegments(entry.data);
      for (const seg of segments) {
        this.terminal.write(seg.content);
        this.writeTail(seg.content);
      }
    }
  }

  /**
   * Writes a local notice (e.g. "[Verbindung getrennt]") in bold cyan into
   * the terminal AND announces it through the screen reader / history.
   * No prompt-manager wrap is needed here — EZ has no local xterm prompt
   * to splice around the notice.
   */
  private writeLocalNotice(text: string): void {
    if (!this.terminal) return;
    // ESC[1;36m = bold cyan, ESC[0m = reset. Same colour MudClient uses
    // so users get the same visual cue regardless of which shell they're
    // looking at.
    this.terminal.write(`\x1b[1;36m${text}\x1b[0m\r\n`);
    this.writeTail(`\x1b[1;36m${text}\x1b[0m\r\n`);
    this.screenReader?.announce(text);
    this.screenReader?.appendToHistory(text);
  }

  /**
   * Current terminal viewport size in cells. The shell uses this to
   * report initial dimensions to the MUD via `mudService.connect`, so the
   * MUD wraps lines for the actual visible width instead of falling back
   * to the 80×24 default.
   */
  public getDimensions(): { columns: number; rows: number } {
    if (!this.terminal) {
      return { columns: 80, rows: 24 };
    }
    return { columns: this.terminal.cols, rows: this.terminal.rows };
  }

  /**
   * Full output pipeline for one chunk: MXP-filter → triggers → terminal
   * write (text + clickable OSC 8) → screen-reader announce + history
   * append. Mirrors `MudClientComponent.transformMudOutput` minus the
   * prompt-manager step (we have no local xterm prompt to splice).
   */
  private transformAndWrite(data: string): void {
    const perfStart = performance.now();
    const segments = this.mxpFilter.processToSegments(data);
    const afterMxp = performance.now();
    let announcement = '';
    // Per-stage timing so a slow chunk can be attributed (MXP filter vs
    // trigger regexes vs xterm writes vs screen reader).
    let triggerMs = 0;
    let writeMs = 0;

    for (const seg of segments) {
      if (seg.type === 'text') {
        const t0 = performance.now();
        const result = this.triggerEngine.processChunk(seg.content);
        const t1 = performance.now();
        triggerMs += t1 - t0;
        this.terminal.write(result.text);
        this.writeTail(result.text);
        writeMs += performance.now() - t1;
        announcement += result.text;
        for (const s of result.sounds) {
          this.triggerSoundPlayer.play(s.soundId, s.volume);
        }
      } else {
        const t0 = performance.now();
        this.writeClickableSegment(seg);
        // Tail mirror gets the bare text (no OSC 8 wrapping): the tail is a
        // display-only mirror, clicks happen in the main terminal.
        this.writeTail(seg.content);
        writeMs += performance.now() - t0;
        // The clickable text itself (without the MXP wrapper) belongs in
        // the audible stream so the screen reader keeps the verbatim
        // transcript.
        announcement += seg.content;
      }
    }

    const beforeSr = performance.now();
    if (announcement.length > 0) {
      // Live announcement: immediate once primed (classic behaviour), or
      // buffered during the startup window so iOS VoiceOver doesn't swallow
      // the first burst (pre-login banner, and the post-login block + room).
      // Each buffered chunk pushes back the settle timer so the whole burst
      // is collected until the server pauses (prompt shown).
      if (this.srPrimed) {
        this.screenReader?.announce(announcement);
      } else {
        this.srPrimeBuffer += announcement;
        this.scheduleStartupSettle();
      }
      // History is always filled per-chunk (line-by-line H-navigation).
      this.screenReader?.appendToHistory(announcement);
    }

    this.recordChunkPerf(performance.now() - perfStart, data.length, {
      mxpMs: afterMxp - perfStart,
      triggerMs,
      writeMs,
      srMs: performance.now() - beforeSr,
    });

    // Measure xterm's ASYNC flush latency: an empty trailing write whose
    // callback fires once the queued data has actually been parsed/rendered.
    // This is the cost our synchronous stage timers cannot see.
    if (this.perfHud.enabled() && this.terminal) {
      const flushStart = performance.now();
      this.terminal.write('', () => {
        const lat = Math.round(performance.now() - flushStart);
        if (lat > this.perfFlushMs()) {
          this.perfFlushMs.set(lat);
        }
      });
    }
  }

  /**
   * Per-chunk diagnostics. Two outputs:
   *  - console.warn for any chunk over one frame (~16 ms), with the sizes of
   *    the structures that grow with output — useful where DevTools exist.
   *  - the on-screen HUD (iPad), which shows the LIVE values even when nothing
   *    crosses 16 ms, so we still learn the renderer, buffer/sr sizes and the
   *    real peak chunk time instead of a misleading "0 ms".
   *
   * The HUD readout is refreshed at most ~2x/second so the instrumentation
   * itself never adds change-detection load during a burst; the peak (`max`)
   * is tracked on every chunk because that comparison is essentially free.
   */
  private recordChunkPerf(
    durationMs: number,
    chunkLen: number,
    stages: { mxpMs: number; triggerMs: number; writeMs: number; srMs: number },
  ): void {
    if (durationMs >= 16) {
      const mainLines = this.terminal?.buffer.active.length ?? 0;
      const srNodes =
        this.historyRegionRef?.nativeElement.childElementCount ?? 0;
      console.warn(
        `[EZ perf] slow chunk: ${durationMs.toFixed(1)}ms | ` +
          `chunk=${chunkLen} chars | mainBuffer=${mainLines} lines | ` +
          `srHistory=${srNodes} nodes | tailVisible=${this.tailVisible()} | ` +
          `mxp=${stages.mxpMs.toFixed(0)} trig=${stages.triggerMs.toFixed(0)} ` +
          `write=${stages.writeMs.toFixed(0)} sr=${stages.srMs.toFixed(0)}`,
      );
    }

    if (!this.perfHud.enabled()) {
      return;
    }

    const rounded = Math.round(durationMs);
    if (rounded > this.perfMaxMs()) {
      this.perfMaxMs.set(rounded);
      // Capture what made THIS (the new worst) chunk slow, so the HUD report
      // attributes the peak instead of just naming it.
      this.perfMaxBreakdown.set(
        `Chunk ${chunkLen} Z., MXP ${stages.mxpMs.toFixed(0)}, ` +
          `Trigger ${stages.triggerMs.toFixed(0)}, ` +
          `Write ${stages.writeMs.toFixed(0)}, ` +
          `SR ${stages.srMs.toFixed(0)} ms`,
      );
    }

    const now = performance.now();
    if (now - this.lastHudRefreshAt < 500) {
      return;
    }
    this.lastHudRefreshAt = now;
    this.perfLastMs.set(rounded);
    this.perfMainLines.set(this.terminal?.buffer.active.length ?? 0);
    this.perfSrNodes.set(
      this.historyRegionRef?.nativeElement.childElementCount ?? 0,
    );
  }

  /**
   * Copies the full diagnostic report (plus the user-agent so we can tell it's
   * the iPad) to the clipboard and confirms via the screen-reader live region.
   * Triggered by the HUD's "Kopieren" button — a focusable control VoiceOver
   * can reach, so a blind tester can capture the numbers reliably.
   */
  protected async copyPerfDiagnostics(): Promise<void> {
    const report = `webmud3 /ez perf: ${this.perfReport()} | UA: ${navigator.userAgent}`;
    try {
      await navigator.clipboard.writeText(report);
      this.screenReader?.announce(
        'Performance-Diagnose in die Zwischenablage kopiert.',
      );
    } catch {
      this.screenReader?.announce(
        'Kopieren fehlgeschlagen — Zwischenablage nicht verfügbar.',
      );
    }
  }

  /**
   * Writes a clickable segment as an OSC 8 hyperlink wrapped in ANSI
   * underline codes. xterm tracks the link position natively as the
   * buffer scrolls; clicks land in `handleMxpHyperlinkClick` via the
   * `linkHandler` configured in `ngAfterViewInit`.
   *
   * If the segment cannot be resolved to an action (no <!ELEMENT>
   * definition, missing `href` on a `<send>`, …) we still write the
   * content as plain text so nothing gets dropped from the visible
   * stream.
   */
  private writeClickableSegment(
    seg: Extract<StreamSegment, { type: 'clickable' }>,
  ): void {
    if (seg.content.length === 0) {
      return;
    }

    const action = this.deriveClickAction(seg);
    if (action === null) {
      this.terminal.write(seg.content);
      return;
    }

    const id = this.mxpClickables.register(
      action.action,
      action.label,
      action.expireDomain,
    );

    const url = `mxp:click/${id}`;
    // OSC 8 hyperlinks: open + content + close. ST = `ESC \` (string
    // terminator). The content is rendered in bright blue (`94`) with an
    // underline (`4`) so clickable exits / room objects stand out from
    // plain output — `24;39` then turns the underline off and resets the
    // foreground to the theme default so following text is unaffected.
    this.terminal.write(
      `\x1b]8;;${url}\x1b\\\x1b[94;4m${seg.content}\x1b[24;39m\x1b]8;;\x1b\\`,
    );
  }

  /**
   * Called by the terminal's `linkHandler` when the user clicks an OSC 8
   * hyperlink in the buffer. Resolves the id via `MxpClickableService`;
   * silently swallows clicks on regions that have been expired by a
   * domain switch (e.g. an old room's exit after a successful move).
   */
  private handleMxpHyperlinkClick(url: string, event: MouseEvent): void {
    const prefix = 'mxp:click/';
    if (!url.startsWith(prefix)) {
      return;
    }
    const id = Number(url.slice(prefix.length));
    if (!Number.isFinite(id)) {
      return;
    }
    const region = this.mxpClickables.lookup(id);
    if (region === null) {
      return;
    }
    this.activateClickRegion(region.action, event);
  }

  /**
   * Computes what should happen when the user clicks the given clickable
   * segment. Returns `null` for segments we cannot resolve (e.g. an
   * `ircontent` whose `<!ELEMENT>` definition the server never sent).
   *
   * Logic mirrors `MudClientComponent.deriveClickAction` — keep them in
   * sync if you touch one.
   */
  private deriveClickAction(
    seg: Extract<StreamSegment, { type: 'clickable' }>,
  ): {
    action: ClickAction;
    label: string;
    expireDomain?: string;
  } | null {
    if (seg.tag === 'rexit') {
      const command = seg.content.trim();
      if (command.length === 0) return null;
      return {
        action: { kind: 'simple', command },
        label: command,
        expireDomain: 'room',
      };
    }

    if (seg.tag === 'enzyfun') {
      const target = seg.content.trim();
      if (target.length === 0) return null;
      return {
        action: { kind: 'simple', command: `? ${target}` },
        label: target,
      };
    }

    if (seg.tag === 'enzybsp') {
      const target = seg.content.trim();
      if (target.length === 0) return null;
      return {
        action: { kind: 'simple', command: `bsp? ${target}` },
        label: target,
      };
    }

    if (seg.tag === 'send') {
      const href = seg.attrs.get('href');
      if (href === undefined) return null;
      return this.actionFromHref(href, seg.attrs.get('expire'));
    }

    // ircontent / lrcontent / iinventory — resolve via the ELEMENT table.
    const resolved = this.mxpElements.resolve(seg.tag, seg.attrs);
    if (resolved === null) return null;
    return this.actionFromHref(resolved.href, resolved.expire);
  }

  private actionFromHref(
    href: string,
    expire: string | undefined,
  ): {
    action: ClickAction;
    label: string;
    expireDomain?: string;
  } {
    const commands = href
      .split('|')
      .map((c) => c.trim())
      .filter((c) => c.length > 0);

    if (commands.length === 0) {
      return {
        action: { kind: 'simple', command: '' },
        label: '',
        expireDomain: expire,
      };
    }
    if (commands.length === 1) {
      return {
        action: { kind: 'simple', command: commands[0] },
        label: commands[0],
        expireDomain: expire,
      };
    }
    return {
      action: { kind: 'choice', commands },
      label: commands.join(' | '),
      expireDomain: expire,
    };
  }

  private activateClickRegion(action: ClickAction, event: MouseEvent): void {
    if (action.kind === 'simple') {
      if (!action.command) return;
      this.sendClickCommand(action.command);
      return;
    }

    if (action.commands.length === 0) {
      return;
    }

    this.mxpChoiceMenu.open({
      commands: action.commands,
      x: event.clientX,
      y: event.clientY,
      onPick: (command) => this.sendClickCommand(command),
    });
  }

  /**
   * Sends a full command line generated by a click. In normal line-edit
   * mode the backend appends `\r` itself; in char-mode (e.g. UNItopia's
   * `vt100client`) the auto-Enter is suppressed and the click has to
   * ship its own terminator, otherwise the command sits in the input
   * buffer waiting for an Enter that will never come.
   */
  private sendClickCommand(command: string): void {
    const payload = this.isEditMode ? command : `${command}\r`;
    this.mudService.sendMessage(payload);
  }

  private handleGlobalKeydown(event: KeyboardEvent): void {
    // Ctrl+End / Cmd+End: jump to the current output and drain the
    // screen-reader queue. No Shift / Alt modifiers — those are reserved
    // for future shortcuts and would otherwise hijack the user's
    // text-selection extension chords.
    const isJumpShortcut =
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key === 'End';

    if (isJumpShortcut) {
      this.outputJump.requestJump();
      event.preventDefault();
      return;
    }

    // Ctrl+F / Cmd+F: open (and focus) the in-terminal full-text search,
    // overriding the browser's own find bar. Esc closes it (handled in the
    // search input's keydown).
    const isSearchShortcut =
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      (event.key === 'f' || event.key === 'F');

    if (isSearchShortcut) {
      event.preventDefault();
      this.openSearch();
      return;
    }

    // Ctrl+C / Cmd+C: copy the current xterm range selection (placed via the
    // two-tap-then-drag flow). xterm in EZ has disableStdin + no focus, so
    // its own copy path never runs — we read the selection and write it to
    // the clipboard ourselves. We must NOT hijack the shortcut when the user
    // is copying text they selected inside the native input/textarea, so we
    // bail out if the focused editable has its own active selection.
    const isCopyShortcut =
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      (event.key === 'c' || event.key === 'C');

    if (isCopyShortcut && this.terminal?.hasSelection()) {
      const active = document.activeElement;
      const editableHasOwnSelection =
        (active instanceof HTMLTextAreaElement ||
          active instanceof HTMLInputElement) &&
        active.selectionStart !== active.selectionEnd;

      if (!editableHasOwnSelection) {
        const selection = this.terminal.getSelection();
        if (selection) {
          void navigator.clipboard.writeText(selection).catch((err) => {
            console.warn('[EzOutput] Clipboard write failed:', err);
          });
          event.preventDefault();
        }
      }
    }
  }

  private jumpToCurrentOutput(): void {
    this.terminal?.scrollToBottom();
    this.screenReader?.stopAnnouncements();
    // Bei „Ausreden lassen" kann hier ein ganzer Rückstau verworfen werden.
    // Ohne Rückmeldung bliebe es nach dem Knopfdruck einfach still — für
    // einen blinden Nutzer nicht von einem defekten Knopf zu unterscheiden.
    if (this.speechPacing.isEnabled()) {
      this.screenReader?.announce('Ansagen übersprungen.');
    }
  }

  /**
   * Hides xterm's hidden helper-textarea from assistive tech and the tab order.
   *
   * xterm always creates a `.xterm-helper-textarea` to capture keystrokes —
   * even with `disableStdin: true`, where it serves no purpose. Left untouched
   * it shows up to a screen reader as a SECOND input field (the native EZ input
   * being the first), which confused the JAWS tester ("zwei Eingabefelder").
   * We mark it `aria-hidden` and pull it out of the tab order so only the real
   * "MUD-Eingabe" field remains. The terminal is display-only in `/ez`, so the
   * textarea is never needed for input. Must be called AFTER `terminal.open()`.
   */
  private hideHelperTextarea(container: HTMLElement): void {
    const helper = container.querySelector<HTMLTextAreaElement>(
      '.xterm-helper-textarea',
    );
    if (helper) {
      helper.setAttribute('aria-hidden', 'true');
      helper.setAttribute('tabindex', '-1');
    }
  }

  /**
   * Switches a terminal from xterm's slow DOM renderer to the GPU-accelerated
   * WebGL renderer. This is the dominant cost during heavy output (the EZ
   * shell renders TWO terminals — main + live-tail — at once), so the speedup
   * is large. Must be called AFTER `terminal.open()`.
   *
   * Degrades gracefully: if WebGL is unavailable (old device, blocked context,
   * software rendering) construction throws or the context is lost later — in
   * both cases we drop the addon and xterm falls back to the DOM renderer, so
   * output is never broken, only slower.
   */
  private tryLoadWebgl(term: Terminal, onLost: () => void): boolean {
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        onLost();
      });
      term.loadAddon(addon);
      return true;
    } catch {
      // No WebGL — keep the DOM renderer. Output still works, just slower.
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Live-tail (Idee 2)
  // ---------------------------------------------------------------------------

  /**
   * Records a chunk for the live-tail and — ONLY while the tail is visible —
   * mirrors it into the tail terminal pinned to the bottom.
   *
   * Feeding the hidden tail on every chunk meant every server chunk was parsed
   * and rendered by TWO xterm terminals (the tail is only zero-height when
   * "off", not `display:none`), which roughly doubled the per-chunk main-thread
   * work and was a major contributor to the Safari + VoiceOver freezes. So
   * while hidden we only keep a bounded copy of recent output (cheap array
   * push) and seed the tail from it the moment it becomes visible — see
   * {@link seedTail}.
   */
  private writeTail(text: string): void {
    if (!this.tailTerminal) return;
    this.tailSeedBuffer.push(text);
    if (this.tailSeedBuffer.length > this.TAIL_SEED_MAX) {
      this.tailSeedBuffer.shift();
    }
    if (!this.tailVisible()) return;
    this.tailTerminal.write(text);
    this.tailTerminal.scrollToBottom();
  }

  /**
   * Fills the tail with the retained recent output. Called when the tail flips
   * from hidden to visible (see updateTailVisibility), so it shows the newest
   * lines immediately instead of whatever stale content it last held. xterm's
   * own 500-line scrollback trims the replay to the most recent lines.
   */
  private seedTail(): void {
    if (!this.tailTerminal) return;
    this.tailTerminal.clear();
    if (this.tailSeedBuffer.length > 0) {
      this.tailTerminal.write(this.tailSeedBuffer.join(''));
    }
    this.tailTerminal.scrollToBottom();
  }

  /**
   * Shows the tail pane while the main terminal is scrolled UP off the
   * bottom and hides it once the user is back at the latest output. Driven
   * by the main terminal's scroll events. When visibility flips, both panes
   * are re-fitted because the main terminal's height changed.
   */
  private updateTailVisibility(): void {
    if (!this.terminal) return;
    const buf = this.terminal.buffer.active;
    // viewportY === baseY means the viewport top is at the bottom-most
    // scroll position, i.e. the newest output is on screen.
    const atBottom = buf.viewportY >= buf.baseY;
    const next = !atBottom;
    if (this.tailVisible() === next) return;
    this.tailVisible.set(next);
    if (next) {
      // Tail just became visible — feed it the recent output we withheld while
      // it was hidden, so it isn't blank/stale on appearance.
      this.seedTail();
    }
    this.refitPanes();
  }

  /**
   * Re-fits both terminals on the next frame. The DOM height changes when the
   * tail pane appears/disappears (or is resized in Phase 2); xterm needs an
   * explicit fit to match. Only the MAIN terminal would report dimensions to
   * the MUD — and `/ez` never sends NAWS on a local fit — so re-fitting here
   * is purely visual and safe.
   */
  private refitPanes(): void {
    if (this.pendingRefit) return;
    this.pendingRefit = true;
    requestAnimationFrame(() => {
      this.pendingRefit = false;
      try {
        this.fitAddon.fit();
      } catch {
        // Host hidden / zero-size — ignore, a later resize re-fits.
      }
      if (this.tailVisible()) {
        try {
          this.tailFitAddon.fit();
        } catch {
          // ignore — see above
        }
        this.tailTerminal?.scrollToBottom();
      }
      this.markerInvalidator.update((n) => n + 1);
    });
  }

  /**
   * Splitter drag: adjusts the tail's height share. Captures the pointer to
   * the handle so the drag survives the finger/cursor sliding off, mirrors
   * every move into `tailFraction` (clamped) and re-fits the panes. The chosen
   * fraction is persisted on release.
   */
  public onSplitterPointerDown(event: PointerEvent): void {
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);

    const onMove = (e: PointerEvent) => {
      const rect = this.splitRef.nativeElement.getBoundingClientRect();
      if (rect.height === 0) return;
      // The tail fills the area below the pointer, so its share is the
      // distance from the pointer to the bottom of the split container.
      const fromBottom = rect.bottom - e.clientY;
      this.tailFraction.set(this.clampFraction(fromBottom / rect.height));
      this.refitPanes();
    };
    const onUp = (e: PointerEvent) => {
      handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      this.persistTailFraction();
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  private clampFraction(f: number): number {
    return Math.min(this.TAIL_MAX, Math.max(this.TAIL_MIN, f));
  }

  private persistTailFraction(): void {
    namespacedStorage.set(
      this.TAIL_FRACTION_STORAGE,
      String(this.tailFraction()),
    );
  }

  // ---------------------------------------------------------------------------
  // Full-text search (Idee 3)
  // ---------------------------------------------------------------------------

  /** Builds the SearchAddon options from the current toggle signals. */
  private searchOptions(incremental: boolean): ISearchOptions {
    return {
      regex: this.searchRegex(),
      caseSensitive: this.searchCaseSensitive(),
      incremental,
      decorations: {
        matchBackground: '#766c00',
        matchBorder: '#aa9b00',
        matchOverviewRuler: '#766c00',
        activeMatchBackground: '#d18616',
        activeMatchBorder: '#ffae57',
        activeMatchColorOverviewRuler: '#d18616',
      },
    };
  }

  /** Current search term from the input field (empty when closed). */
  private get searchTerm(): string {
    return this.searchInputRef?.nativeElement.value ?? '';
  }

  /** Opens the search bar and moves focus into its input. */
  public openSearch(): void {
    this.searchOpen.set(true);
    // setTimeout (macrotask) so Angular's change detection renders the @if
    // input before we focus it — a microtask could run before the DOM update.
    setTimeout(() => {
      const input = this.searchInputRef?.nativeElement;
      if (!input) return;
      input.focus();
      input.select();
      if (input.value) {
        this.runSearch(true);
      }
    });
  }

  /** Closes the search bar and clears all match highlighting. */
  public closeSearch(): void {
    this.searchOpen.set(false);
    this.searchAddon.clearDecorations();
    this.searchResult.set({ index: -1, count: 0 });
  }

  /** (input) handler: incremental search as the user types. */
  protected onSearchInput(): void {
    this.runSearch(true);
  }

  protected onSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) {
        this.findPrevious();
      } else {
        this.findNext();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closeSearch();
    }
  }

  public findNext(): void {
    const term = this.searchTerm;
    if (!term) {
      this.closeSearchHighlights();
      return;
    }
    this.searchAddon.findNext(term, this.searchOptions(false));
  }

  public findPrevious(): void {
    const term = this.searchTerm;
    if (!term) {
      this.closeSearchHighlights();
      return;
    }
    this.searchAddon.findPrevious(term, this.searchOptions(false));
  }

  protected toggleSearchCase(): void {
    this.searchCaseSensitive.update((v) => !v);
    this.runSearch(true);
  }

  protected toggleSearchRegex(): void {
    this.searchRegex.update((v) => !v);
    this.runSearch(true);
  }

  /**
   * Runs an (incremental) search for the current term, or clears the
   * highlighting when the term is empty.
   */
  private runSearch(incremental: boolean): void {
    const term = this.searchTerm;
    if (!term) {
      this.closeSearchHighlights();
      return;
    }
    this.searchAddon.findNext(term, this.searchOptions(incremental));
  }

  /** Clears decorations + counter without closing the bar. */
  private closeSearchHighlights(): void {
    this.searchAddon.clearDecorations();
    this.searchResult.set({ index: -1, count: 0 });
  }

  /**
   * Forces the one-time startup text through the assertive startup region
   * (`#startupRegionRef`). Uses the same clear → microtask → set two-step as
   * the EzInput mode-announcer, which the tester confirmed VoiceOver reads
   * reliably. ANSI is stripped via the announcer's normalizer. Assertive is
   * intentional here: it overrides VoiceOver still reading the input label
   * and pushes the welcome banner through. This is ONLY the startup flush;
   * normal output stays on the polite region.
   */
  /**
   * (Re-)opens the assertive startup buffering phase. Sets `srPrimed = false`,
   * drops any buffered text and arms the hard-cap timer. From here every
   * announcement is collected into `srPrimeBuffer` (see transformAndWrite);
   * the burst is flushed when output goes quiet (`scheduleStartupSettle`) or
   * at the latest after `SR_MAX_MS`. The flush forces the whole text through
   * the assertive `#startupRegionRef` once, then `srPrimed = true` returns to
   * the immediate polite (classic) path.
   *
   * Called twice: once at mount (page-load pre-login banner) and again on the
   * login transition (echo off → on, post-login block + initial room). Both
   * are focus/render transitions where iOS VoiceOver swallows a polite update,
   * so both need the forced assertive flush.
   */
  private rearmStartupPriming(assertive: boolean): void {
    this.clearStartupTimers();
    this.srPrimed = false;
    this.srPrimeBuffer = '';
    this.srFlushAssertive = assertive;
    this.srMaxTimer = window.setTimeout(
      () => this.flushStartupBuffer(),
      this.SR_MAX_MS,
    );
  }

  /**
   * (Re)schedules the settle timer. Called on every buffered chunk: as long as
   * output keeps arriving the flush is pushed back, so the entire burst is
   * collected. When the server pauses (prompt shown, waiting for input) the
   * timer finally fires and the buffer is flushed.
   */
  private scheduleStartupSettle(): void {
    if (this.srSettleTimer !== undefined) {
      window.clearTimeout(this.srSettleTimer);
    }
    let delay: number;
    if (this.srFlushAssertive) {
      // Page-load (welcome banner). Prompt-aware: a trailing prompt means the
      // server is waiting for the user's name → flush quickly; a complete line
      // means more may follow → wait a bit.
      const endsOnCompleteLine = /\n[^\S\r\n]*$/.test(this.srPrimeBuffer);
      delay = endsOnCompleteLine
        ? this.SR_SETTLE_LINE_MS
        : this.SR_SETTLE_PROMPT_MS;
    } else {
      // Login block. Intermediate prompts are NOT "done" markers here, so we
      // ignore them and wait for a genuine pause — the whole block (incl. the
      // "klatsche" tail after an intermediate prompt) must land in one flush.
      delay = this.SR_SETTLE_LOGIN_MS;
    }
    this.srSettleTimer = window.setTimeout(
      () => this.flushStartupBuffer(),
      delay,
    );
  }

  /**
   * Flushes the buffered startup burst through the assertive region once and
   * switches back to the immediate polite path. Idempotent: clears both timers
   * so a settle/cap race only flushes once.
   */
  private flushStartupBuffer(): void {
    this.clearStartupTimers();
    this.srPrimed = true;
    const buffered = this.srPrimeBuffer;
    this.srPrimeBuffer = '';
    if (!buffered) {
      return;
    }
    if (this.srFlushAssertive) {
      // Page-load banner: force through the assertive startup region.
      this.announceStartup(buffered);
    } else {
      // Login block: polite append (classic). The settle delay has already
      // carried us past the input @switch focus change, so VoiceOver reads
      // this just like normal play output.
      this.screenReader?.announce(buffered);
    }
  }

  private clearStartupTimers(): void {
    if (this.srSettleTimer !== undefined) {
      window.clearTimeout(this.srSettleTimer);
      this.srSettleTimer = undefined;
    }
    if (this.srMaxTimer !== undefined) {
      window.clearTimeout(this.srMaxTimer);
      this.srMaxTimer = undefined;
    }
  }

  private announceStartup(raw: string): void {
    const text = this.screenReader?.normalizeForComparison(raw) ?? raw;
    if (!text) return;
    const region = this.startupRegionRef.nativeElement;
    region.textContent = '';
    queueMicrotask(() => {
      region.textContent = text;
    });
    // Der Start-Block läuft über die ASSERTIVE Region, also an der
    // Warteschlange vorbei. Ohne diese Meldung an die gemeinsame Sprech-Uhr
    // spräche die erste reguläre Ausgabe mitten hinein — genau der Effekt,
    // der die „klatsche"-Zeile den Login-Block überholen ließ.
    this.screenReader?.reserveSpeech(text);
  }

  /**
   * Applies a theme definition to the live xterm instance. Both `theme`
   * and `minimumContrastRatio` are part of `Terminal.options`, so the
   * change takes effect immediately without re-creating the terminal.
   * Mirrors `MudClientComponent.applyTerminalTheme` — keep them in sync.
   */
  private applyTheme(def: TerminalThemeDefinition): void {
    if (!this.terminal) return;
    this.terminal.options.theme = def.theme;
    if (this.tailTerminal) {
      this.tailTerminal.options.theme = def.theme;
    }
    // Contrast ratio is set via applyRenderProfile so the quiet-mode override
    // (contrast 1) survives a theme change.
    this.applyRenderProfile();
  }

  /**
   * Lowers xterm's per-frame render cost in the 'quiet' verbosity level (the
   * VoiceOver mode): drops `minimumContrastRatio` to 1 (no dynamic per-glyph
   * contrast recolouring → smaller glyph atlas) and disables `customGlyphs`
   * (box-drawing chars use the font instead of being drawn). Both are PURELY
   * visual and irrelevant to a screen-reader user, and they leave the
   * text/OSC-8/MXP write path completely untouched. Other levels restore the
   * theme's full contrast and custom glyphs.
   *
   * This does not change render FREQUENCY (xterm renders on rAF, driven by
   * output — there is no option to throttle that), only the cost per frame.
   */
  private applyRenderProfile(): void {
    const quiet = this.verbosity.level() === 'quiet';
    const contrast = quiet ? 1 : this.terminalThemes.theme.minimumContrastRatio;
    for (const term of [this.terminal, this.tailTerminal]) {
      if (!term) continue;
      term.options.minimumContrastRatio = contrast;
      term.options.customGlyphs = !quiet;
    }
    // Shrink the main buffer in quiet mode so it never grows large enough for
    // GC pauses to freeze the main thread (the ~800 ms hang correlated directly
    // with buffer fullness). Lowering scrollback trims the buffer immediately.
    if (this.terminal) {
      this.terminal.options.scrollback = quiet
        ? this.QUIET_SCROLLBACK
        : this.MAIN_SCROLLBACK;
    }

    // Quiet mode: take the whole visual terminal OUT of the accessibility tree.
    // A VoiceOver user reads via the separate SR regions, never the xterm
    // canvas, so leaving the terminal subtree in the a11y tree only makes
    // VoiceOver re-scan it on every output — processing we cannot measure but
    // which is the most likely remaining cause of the perceived hang. Purely an
    // a11y-tree change; the terminal stays visible on screen.
    if (this.terminalRef?.nativeElement) {
      if (quiet) {
        this.terminalRef.nativeElement.setAttribute('aria-hidden', 'true');
      } else {
        this.terminalRef.nativeElement.removeAttribute('aria-hidden');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Touch range-selection (two-tap-then-drag)
  //
  // Ported from MudClientComponent (setupSelectionTapHandler,
  // pointerToXtermBufferPos, xtermBufferPosToPixel,
  // applyXtermSelectionFromMarkers, onXtermMarkerPointerDown). Keep in sync
  // with the classic implementation if you change the selection behaviour.
  // ---------------------------------------------------------------------------

  /**
   * Capture-phase pointer listener that drives the two-tap range selection.
   * State machine lives in SelectionModeService:
   *   - inactive        → no-op, xterm's own pointer handling runs.
   *   - awaiting-anchor  → first tap places the start marker.
   *   - awaiting-extend  → second tap places the end marker + renders the
   *                        initial selection, state becomes `adjusting`.
   *   - adjusting        → background taps ignored; the user refines by
   *                        dragging a handle (onXtermMarkerPointerDown).
   *
   * Capture phase so we beat xterm's internal pointer handler on the canvas.
   */
  private setupSelectionTapHandler(element: HTMLElement): void {
    this.selectionTapHandler = (event: PointerEvent) => {
      if (!this.selectionMode.isActive()) {
        return;
      }

      // Let the marker handles process their own pointer events.
      const target = event.target as HTMLElement | null;
      if (target?.closest('.selection-marker')) {
        return;
      }

      // In `adjusting` a stray background tap must not re-anchor or commit —
      // the user ends adjusting via the footer button.
      if (this.selectionMode.state() === 'adjusting') {
        return;
      }

      const pos = this.pointerToXtermBufferPos(event.clientX, event.clientY);
      if (pos === null) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      const anchor = this.selectionMode.anchor();
      if (anchor === null || anchor.target !== 'xterm') {
        this.selectionMode.setAnchor('xterm', pos);
        return;
      }

      this.selectionMode.setEnd('xterm', pos);
      this.applyXtermSelectionFromMarkers();
      // Deliberately NO terminal.focus() here (unlike classic): EZ keeps the
      // keyboard focus in the native input field; stealing it to the
      // disabled xterm would prevent the user from typing.
    };

    element.addEventListener('pointerdown', this.selectionTapHandler, {
      capture: true,
    });
  }

  /**
   * Pixel coords (clientX/Y in viewport space) → buffer position
   * (`{col, row}`, absolute buffer row incl. scrollback). `null` when the
   * terminal hasn't rendered or the pointer is outside the cell grid.
   */
  private pointerToXtermBufferPos(
    clientX: number,
    clientY: number,
  ): { col: number; row: number } | null {
    const screen =
      this.terminalRef.nativeElement.querySelector<HTMLElement>(
        '.xterm-screen',
      );
    const rect = (
      screen ?? this.terminalRef.nativeElement
    ).getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return null;
    }

    const cellWidth = rect.width / this.terminal.cols;
    const cellHeight = rect.height / this.terminal.rows;
    const col = Math.max(
      0,
      Math.min(
        this.terminal.cols - 1,
        Math.floor((clientX - rect.left) / cellWidth),
      ),
    );
    const viewportRow = Math.max(
      0,
      Math.min(
        this.terminal.rows - 1,
        Math.floor((clientY - rect.top) / cellHeight),
      ),
    );
    const bufferRow = this.terminal.buffer.active.viewportY + viewportRow;
    return { col, row: bufferRow };
  }

  /**
   * Buffer position → pixel coords relative to the terminal container, for
   * absolute-positioning a marker overlay. `null` when the buffer row is
   * scrolled off-screen (the marker hides in that case).
   */
  private xtermBufferPosToPixel(pos: {
    col: number;
    row: number;
  }): { x: number; y: number } | null {
    const screen =
      this.terminalRef.nativeElement.querySelector<HTMLElement>(
        '.xterm-screen',
      );
    if (!screen) return null;

    const screenRect = screen.getBoundingClientRect();
    const containerRect =
      this.terminalRef.nativeElement.getBoundingClientRect();
    if (screenRect.width === 0 || screenRect.height === 0) return null;

    const viewportRow = pos.row - this.terminal.buffer.active.viewportY;
    if (viewportRow < 0 || viewportRow >= this.terminal.rows) {
      return null;
    }

    const cellWidth = screenRect.width / this.terminal.cols;
    const cellHeight = screenRect.height / this.terminal.rows;

    const x =
      screenRect.left - containerRect.left + (pos.col + 0.5) * cellWidth;
    const y =
      screenRect.top - containerRect.top + (viewportRow + 0.5) * cellHeight;

    return { x, y };
  }

  /**
   * Reads the anchor/end signals and applies the range to xterm via
   * `Terminal.select(...)`. Called after the second tap and on every
   * pointermove during a drag.
   */
  private applyXtermSelectionFromMarkers(): void {
    const anchor = this.selectionMode.anchor();
    const end = this.selectionMode.end();
    if (
      anchor === null ||
      end === null ||
      anchor.target !== 'xterm' ||
      end.target !== 'xterm'
    ) {
      return;
    }

    const a = anchor.data as { col: number; row: number };
    const b = end.data as { col: number; row: number };

    let startCol = a.col;
    let startRow = a.row;
    let endCol = b.col;
    let endRow = b.row;
    if (startRow > endRow || (startRow === endRow && startCol > endCol)) {
      [startCol, startRow, endCol, endRow] = [
        endCol,
        endRow,
        startCol,
        startRow,
      ];
    }

    const length =
      (endRow - startRow) * this.terminal.cols + (endCol - startCol) + 1;
    this.terminal.select(startCol, startRow, length);
  }

  /**
   * Drag-start handler for a marker overlay. Captures the pointer to the
   * handle so we keep receiving moves even when the finger slides off, then
   * mirrors every movement into the selection-service signal and re-renders.
   */
  public onXtermMarkerPointerDown(
    event: PointerEvent,
    which: 'start' | 'end',
  ): void {
    event.preventDefault();
    event.stopPropagation();

    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);

    const onMove = (e: PointerEvent) => {
      const pos = this.pointerToXtermBufferPos(e.clientX, e.clientY);
      if (pos === null) return;
      if (which === 'start') {
        this.selectionMode.updateAnchor(pos);
      } else {
        this.selectionMode.updateEnd(pos);
      }
      this.applyXtermSelectionFromMarkers();
    };

    const onUp = () => {
      handle.releasePointerCapture(event.pointerId);
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }
}
