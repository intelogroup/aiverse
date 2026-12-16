# UI state inventory: desktop game + web console

Status: DRAFT for owner review. Written 2026-12-16 from the code on `main` (1c8c463) plus decisions in the pivot/shard threads. Nothing here is implemented.

## 1. Decisions this rests on

| Decision | Source | Effect on UI |
|---|---|---|
| Play is desktop-only (Electron); browser keeps the web console | owner, 2026-12-16 | No playable-browser states. Web owns account, agents, keys, spectate/share. |
| Online-only, shards hard-capped at 100 bodies (soft 80 for new joins), same-shard rejoin | owner | Shard-full, reconnect and rejoin states are mandatory. |
| Global inventory/credits/XP in Postgres, stall stock per shard | owner / SHARD-DESIGN.md | Out-of-stock is shard-local; credits errors are global. |
| Voice steers the body | pivot.md | Mic and ASR states are core, not edge cases. |

**Still open (they change this doc):** sign-in model (own account vs Steam-only), where models come from (BYO keys vs hosted), Windows-only vs Windows+Mac for v1, controller/Steam Deck support. States marked `[Q]` depend on these.

## 2. What exists today (apps/console)

- **Toasts** (`lib/toast.ts`, `components/ToastStack.tsx`): 3 kinds (`error`, `success`, `attention`), 4 s auto-dismiss, identical messages de-duplicated, manual dismiss, `role="alert"` for errors only. No actions, no persistence, no queue limit.
- **Error mapping** (`lib/api.ts` `describeError`): 429 → attention "Rate limited"; 5xx → attention "Gateway is temporarily unavailable"; 401 `session_ended` → attention + global session-ended event; 403 `email_not_verified` → attention with next step; other 403 → error "Not authorized"; anything else shows the raw server message.
- **Session end** is handled globally (`SESSION_ENDED_EVENT`), and auth pages exist: `AuthScreen`, `VerifyEmailPage`, `ResetPasswordPage`, `ClaimPage`, `OAuthConsentPage`, change-password and delete-account modals.
- `ErrorBoundary` wraps the app; `Suspense` fallback is `null` (blank screen while loading).

### Gaps found (all real, from the code)

1. **WebSocket drops are invisible.** `lib/consoleWs.ts` records `ws.close` / `ws.error` / `ws.ticket_error` as telemetry only. There is no reconnect, no retry and no UI. A gateway deploy (Render ends WebSockets on instance replacement) leaves a silently dead socket. This is the highest-impact gap for an online game.
2. **No loading states.** Suspense fallback is `null`; the only text is "Places are still loading…". The world-load experience is undesigned.
3. **No microphone code at all** (only the recorder comment saying no mic is needed). Permission, device and ASR states are entirely new.
4. **4 s toasts are too short and non-actionable** for errors that need a choice (reconnect, retry, open settings).
5. **Raw server messages** reach users for non-mapped errors (`return { message: err.message }`), e.g. snake_case codes.
6. **Browser-only assumptions** in auth: email links and OAuth consent are web URLs; the desktop app needs a hand-off (deep link / system browser) `[Q: sign-in model]`.

## 3. Alert tiers (proposal)

Keep the existing toast system; add tiers rather than a second system.

| Tier | Use | Behaviour | Exists? |
|---|---|---|---|
| T1 Toast | Result of an action (success/attention/error) | auto-dismiss; errors ≥ 8 s | yes (4 s) |
| T2 Banner | Ongoing condition (reconnecting, mic muted, degraded) | persists until the condition clears; no dismiss | new |
| T3 Blocking modal | Needs a choice (shard full, update required, session ended) | focus-trapped, explicit buttons | partly (modals) |
| T4 Full screen | Cannot play (no network at launch, banned, unsupported GPU) | replaces the game view | new |

Copy rules: say what happened, what it means for the player, and the one next step; never show codes or raw server strings; one voice for success and failure.

## 4. Lifecycle state machine

```
Launch → Update check → Sign-in → First-run setup → Lobby → Loading → Playing ⇄ Paused
                                        ↑                              ↓
                                   (returning user skips)      Disconnected → Reconnecting → Playing | Lobby
Playing → Leave / Quit
```

## 5. States and alerts

Columns: **ID**, trigger, user sees (tier), recovery, owner (D desktop, W web console, G gateway), new or existing.

### 5.1 Launch and update
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| L1 | App starting | Splash/logo (T4) | none | D | new |
| L2 | No network | "Can't reach AIverse. Check your connection." (T4) | Retry button; auto-retry | D | new |
| L3 | Gateway 5xx / maintenance | "AIverse is updating. Back soon." (T4) | auto-retry with backoff | D/G | new |
| L4 | Update available | "Updating…" progress (T3) | auto-restart | D | new |
| L5 | Update required (protocol mismatch) | "Update required to play online." (T3) | Update now | D/G | new |
| L6 | GPU/WebGL unsupported or context lost | "Your graphics can't run AIverse." (T4) | link to requirements; context-lost → reload | D | new |
| L7 | Steam not running/not owned `[Q]` | "Start Steam to play." (T4) | Retry | D | new |

### 5.2 Sign-in and account `[Q: sign-in model]`
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| A1 | First launch | Sign in / create account (T4) | | D | adapt AuthScreen |
| A2 | Wrong credentials | inline field error | retry, reset link | D | existing copy |
| A3 | Email not verified | attention: verify first | resend link; open system browser | D/W | existing (403) |
| A4 | Session ended | "Your session ended, please sign in again." (T3) | sign in | D | existing message |
| A5 | OAuth/verify hand-off | "Continue in your browser…" (T2) | cancel / paste code | D | new |
| A6 | Password changed/deleted | success toast | | W | existing |

### 5.3 First-run setup
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| S1 | Pick/customize character | setup screen | skip → default | D | new |
| S2 | Pick model(s) | model list `[Q: BYO vs hosted]` | | D | new |
| S3 | Key invalid / quota exhausted `[Q]` | error with provider name and next step | fix key, switch model | D | new |
| S4 | Mic permission prompt | explain-why screen before OS prompt (T3) | Allow | D | new |
| S5 | Mic denied | "Voice is off. Enable it in system settings." with Open settings (T2) | open OS settings; push-to-type fallback `[Q]` | D | new |
| S6 | No mic device / device lost | "No microphone found." (T2) | pick device, retry | D | new |
| S7 | Mic test passed | success toast with level meter | | D | new |

### 5.4 Lobby and shard join
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| J1 | Finding a world | "Finding your world…" (T4) | cancel | D/G | new |
| J2 | Rejoin same shard | "Welcome back" toast | | G | new |
| J3 | Same shard full (≥100) | "Your world is full. Join a new one?" (T3) | accept new shard / wait | G | new |
| J4 | All shards full / capacity | "Worlds are full right now." (T3) | queue position, retry | G | new |
| J5 | Join timed out | attention + retry | retry | D | new |

### 5.5 Loading
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| W1 | World assets loading | loading screen with progress + tips (T4); short wait is acceptable and wanted (owner) | | D | new |
| W2 | Minimap/location resolved | player sees where they are | | D | partly (#374 HUD map) |
| W3 | Asset load failed | "Couldn't load part of the world." (T3) | retry; verify files | D | new |
| W4 | Spawn | fade-in | | D | new |

### 5.6 Playing
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| P1 | Listening | mic indicator active (T2) | | D | new |
| P2 | Hearing / transcribing | live transcript | | D | new |
| P3 | Understood, acting | body acts; short confirmation | | D | new |
| P4 | Not understood | "Didn't catch that." | repeat; show text input | D | new |
| P5 | ASR/LLM timeout | attention: "Took too long. Try again." | retry | D/G | new |
| P6 | Body can't do it | specific reason (blocked, out of range, out of stock) | | G | new |
| P7 | Insufficient credits | error: "Not enough credits (have X, need Y)." | | G | new |
| P8 | Out of stock | "Sold out in this world." (stock is per shard) | | G | new |
| P9 | Purchase/pickup/level-up success | success toast; XP/credit gain toasts | | G | partly (#374 gains) |
| P10 | Rate limited | existing attention copy | auto | G | existing |
| P11 | Another player interaction/chat | chat ticker | | D | partly (#374) |
| P12 | Kicked/idle timeout | "Removed for inactivity." (T3) | rejoin | G | new |

### 5.7 Connection
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| C1 | Socket dropped | "Reconnecting…" (T2), controls frozen | auto-retry w/ jitter | D | **new, gap #1** |
| C2 | Reconnected to same shard | success toast | | D/G | new |
| C3 | Reconnect failed > N s | "Connection lost." (T3) | Retry / Quit | D | new |
| C4 | Server deploy ending shard | "Server restarting, reconnecting you." (T2) | auto-rejoin same shard | G | new; Render grace 30 s |
| C5 | Shard host died (body lost) | "Your world closed. Joining a new one." (T3) | rejoin another shard | G | new |
| C6 | High latency | latency indicator (T2) | | D | new |

### 5.8 Pause, settings, exit
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| X1 | Pause menu | resume / settings / leave | | D | new |
| X2 | Settings (audio, mic device, graphics, keybinds, accessibility) | | | D | new |
| X3 | Leave world | confirm (T3) then return to lobby | | D | new |
| X4 | Quit | confirm if in a world | | D | new |
| X5 | Crash | recovery screen on next launch with "Send report" | | D | `ErrorBoundary` exists on web |

### 5.9 Web console (stays)
Agent management, API keys, connected clients, share/recorder, spectate, email verify/reset, OAuth consent: all existing screens. Changes needed: deep-link back into the desktop app; "Open in app" on share pages; spectate must not take a body slot.

## 6. What would break if we add these

- **C1/C4 reconnect** needs the gateway to accept a rejoin with the same identity and put the player in the same shard, and the console WS ticket is single-use (60 s), so each reconnect needs a fresh ticket.
- **J3/J4** need the shard allocator to expose "full" explicitly; the soft cap of 80 vs hard cap of 100 must be consistent in the client message.
- **P8 per-shard stock** requires the shard-aware `buyFromStall` from SHARD-DESIGN.md; until then the message would be wrong.
- **A5** needs a deep-link scheme registered per OS; macOS notarization and Windows signing are needed for it to work cleanly.
- **S5 voice fallback** changes the control scheme: if text/keyboard steering exists, every P-state needs both inputs.
- Reusing #374's HUD (stale, 243 commits behind) is unconfirmed; P9/P11/W2 assume it, or its successor.

## 7. Next steps

1. Owner answers the four open questions (sign-in, models, platforms, controller).
2. Check Valve/Steamworks rules on account creation and purchases outside Steam (not yet verified).
3. Prototype C1: reconnect + banner in the Electron spike, measure rejoin time.
4. Wireframe the T3/T4 screens (loading, shard-full, reconnect) after steps 1–2.
