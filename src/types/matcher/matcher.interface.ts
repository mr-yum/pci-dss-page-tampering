/**
 * Matcher Interface
 *
 * Strategy interface for script identification and authorization.
 * Enables separation of concerns between identifying scripts and validating their content.
 *
 * @see ../../services/comparison/script.ts for usage
 * @see ../../../specs/001-refactor-script-identification/data-model.md for design rationale
 */

import type { SHA256Hash } from '../hash.js'
import type { InitiatorHop } from '../initiator-chain.js'
import type { InventoryScriptHashInfo } from '../inventory/model.js'
import type { FrameReadings } from '../script.js'
import type { AuthorizationResult } from './authorization-result.js'
import type { AuthorizeOptions } from './authorization-trace.js'

/**
 * Authorization metadata for matchers.
 * Contains information about the authorization decision for audit trail.
 */
export interface AuthorisationInfo {
  /**
   * Human-readable description of what this matcher authorizes
   */
  description: string

  /**
   * Whether this matcher is authorized (true) or explicitly denied (false)
   */
  authorised: boolean

  /**
   * Date when this authorization was granted or denied
   */
  date: Date
}

/**
 * Bounded content evidence for a resource whose full content was never
 * transported (RUM inline scripts, feature 011 / data-model.md §6).
 *
 * Invariants (produced by `agent/src/fingerprint.ts`, validated by the beacon
 * schema): `head` is a STRICT prefix and `tail` a STRICT suffix of the real
 * content, each capped at 128 chars; `length` is the full content's length in
 * UTF-16 code units. `head + "…" + tail` reconstruction is deliberately never
 * used — matchers evaluate head and tail independently as anchored windows,
 * failing secure when a pattern is not soundly evaluable against an excerpt.
 */
export interface ContentWindowEvidence {
  /** Full content length in UTF-16 code units. */
  length: number
  /** Strict prefix of the content, ≤ 128 chars. */
  head: string
  /** Strict suffix of the content, ≤ 128 chars. */
  tail: string
}

/**
 * Generic matchable resource (script or header).
 * Provides common structure for matcher operations.
 *
 * This interface enables type-safe matching across both scripts and headers
 * without requiring type casting workarounds.
 */
export interface Matchable {
  /**
   * Resource name (script URL or header name)
   */
  name: string

  /**
   * Resource content (script source or header value).
   * May be null if fetch failed or content unavailable.
   */
  content: string | null

  /**
   * Optional cryptographic hash (scripts only, undefined for headers).
   * Scripts will always have a hash; headers will have undefined.
   */
  hash?: SHA256Hash

  /**
   * Optional originating URL. The single source of truth for provenance —
   * `HostMatcher` derives the host portion from this on the fly,
   * `UrlMatcher` matches the full URL directly.
   *
   * Populated for:
   *   - Response headers: the URL of the response that emitted the header.
   *   - External scripts: the script's own URL.
   *   - Inline scripts: the initiator URL captured at insertion time (the
   *     URL of the script that called `appendChild` etc.), falling back to
   *     `location.href` for parser-inserted inline scripts in the original
   *     page HTML.
   *
   * Undefined when no URL applies or capture failed. `HostMatcher` /
   * `UrlMatcher` both fail-secure (return false / unauthorized) when this
   * is missing.
   */
  url?: string

  /**
   * Anchored head/tail window evidence, populated ONLY when `content` is null
   * because the full content was never transported (RUM inline scripts whose
   * source exceeds one window). When the whole source fits a window,
   * normalisation promotes it to `content` instead and leaves this unset —
   * so `content` and `contentEvidence` are mutually exclusive by
   * construction. Consumed by `ContentMatcher`; every other matcher ignores
   * it. Synthetic detections never set it, so synthetic behaviour is
   * untouched.
   */
  contentEvidence?: ContentWindowEvidence

  /** Stable checkout workflow identifier (for example `workflow-a`). */
  workflowId?: string

  /**
   * Which pass observed this resource: `inventory` or `detection`.
   *
   * A workflow id is shared by a variation's inventory and detection targets,
   * so it cannot distinguish the two. This can, which is what lets an entry
   * trust a staging-only origin without also trusting it in production.
   */
  targetType?: string

  /**
   * URL of whatever inserted or loaded this script, when attributable —
   * consumed by `InitiatorHostMatcher` so an inventory entry can constrain
   * WHO may load a script, independent of the script's own `url`.
   *
   * Populated for:
   *   - RUM external scripts: the inserting script's URL (agent insertion
   *     patch), falling back to the document URL for parser-inserted tags.
   *   - RUM inline scripts: the same initiator the observation carried (for
   *     inline, `url` holds the identical value per the synthetic inline
   *     semantics — this field exists so external scripts, whose `url` is
   *     their OWN address, can still expose provenance to matchers).
   *   - Synthetic inline scripts: the page-attribution shim's initiator.
   *   - Synthetic external scripts: the CDP request initiator captured by
   *     the response handlers — the script-stack top frame URL **after the
   *     attribution shim's own wrapper frame is taken off** (the shim wraps
   *     `appendChild`, so its frame tops every DOM-inserted request; see
   *     `topCallFrameUrl` in `src/handlers/script.ts`), else the
   *     initiator/document URL when that frame is anonymous (empty URL) or
   *     there is no stack.
   *
   * Undefined when attribution genuinely failed. `InitiatorHostMatcher`
   * fails secure when it is missing or unparseable.
   */
  initiator?: string

  /**
   * Who loaded this script, hop by hop: immediate inserter first, outward to
   * the root (see `../initiator-chain.ts`). Consumed by the transitive form of
   * `InitiatorHostMatcher` and by the `authorisesLoads` trust grant.
   *
   * `chain[0].url` equals `initiator` whenever the CDP top frame (below the
   * shim's wrapper) names the inserting script. Two exceptions, both on the
   * synthetic lane, both where that frame names no script — it is anonymous
   * (empty URL) or the document URL — and the attribution shim's insertion
   * log names the inserter instead:
   *   - an inline inserter (inline code in the markup, or a dynamically
   *     inserted inline script): `initiator` keeps the URL it always carried
   *     (the document), while
   *     `chain[0]` names the inline script by its inline identity, so the walk
   *     can continue through it;
   *   - an external script inserting from inside `eval` / `new Function`
   *     code (whose frames carry no URL) while it is `currentScript`:
   *     `initiator` is the document URL (the anonymous-frame fallback), while
   *     `chain[0]` is that external script, from the shim's record.
   * In both, the string-form `InitiatorHostMatcher` sees the page's host and
   * the transitive form sees the inserter's. Neither is ever a reason to
   * authorise on its own (the shim is page-forgeable).
   *
   * Populated by the synthetic chain resolver after a run, and on the RUM
   * lane from the agent's insertion map (beacon v2, bound by `normalise.ts`).
   * Undefined or empty means no evidence; every consumer fails secure on that.
   */
  initiatorChain?: InitiatorHop[]

  /**
   * Further paths when an ancestor URL was observed with more than one
   * initiator (the walk forks). Every path shares `initiatorChain[0]` — the
   * immediate inserter is exact evidence — and differs only above it.
   * Consumers treat a match on any path as a match.
   */
  alternateInitiatorChains?: InitiatorHop[][]

  /**
   * URL of the frame the browser loaded this script into: the frame that
   * issued an external script's network request, as Chrome's frame tree
   * reports it when the response arrives. Browser evidence, unlike the chain:
   * page code can name any URL in a call frame, but cannot make a request
   * issue from a cross-origin frame's document. Consumed only by a transitive
   * `InitiatorHostMatcher` with `kinds`, to bind a `document` hop to the
   * script's own frame.
   *
   * Synthetic external scripts only. Never set for inline scripts (only the
   * top-level document's are read, and their frame adds nothing a page
   * cannot already claim), on the real-user lane (the agent cannot report the
   * frame tree; a beacon is page-authored), for a request with no frame (a
   * worker), or when the same script was captured from frames on different
   * origins and so has no single frame — every case leaves `document` hops
   * unbound, which can only remove matches.
   *
   * When the run recorded the frame's URL as the request was sent, the
   * reading at the response must agree with it on origin, so a frame that
   * navigated between the two binds nothing. (Unrelated to a workflow step's
   * `frameUrl`, which is a pattern locating a frame to act in.)
   */
  frameUrl?: string
  /**
   * Diagnostics only, and never read by a matcher: the readings behind
   * `frameUrl` (see `FrameReadings`), carried so the auditor report can say
   * why a synthetic external script has no frame. Never set on the real-user
   * lane.
   */
  frameReadings?: FrameReadings
}

/**
 * Detected script structure for matcher operations.
 * Extends Matchable with required hash field for scripts.
 *
 * Contains script name (URL or identifier) and content for matching.
 * Backward compatible with existing code.
 */
export type DetectedScript = Matchable & {
  /**
   * SHA-256 hash of content (computed on detection).
   * Required for scripts (not optional like in base Matchable).
   */
  hash: SHA256Hash
}

/**
 * Generic strategy interface for script and header matching operations.
 *
 * Type parameter T allows matchers to work with any Matchable resource:
 * - Generic matchers (NameMatcher, ContentMatcher, HeaderNameMatcher): Matcher<Matchable>
 * - Script-specific matchers (HashMatcher): Matcher<DetectedScript>
 * - Composite matchers (OrMatcher, AndMatcher): Matcher<T extends Matchable>
 *
 * Implementations:
 * - NameMatcher: Matches by script name/URL using regex (case-sensitive)
 * - HeaderNameMatcher: Matches by header name using regex (case-insensitive per RFC 7230)
 * - ContentMatcher: Matches by script/header content using regex
 * - HashMatcher: Matches by cryptographic hash (SHA-256, scripts only)
 * - OrMatcher: Composite matcher with OR logic (any child matches)
 * - AndMatcher: Composite matcher with AND logic (all children match)
 *
 * Pattern: Strategy Pattern + Composite Pattern (per research.md R1, R2)
 */
export interface Matcher<T extends Matchable = Matchable> {
  /**
   * Returns the matcher type discriminator.
   * Used for logging, debugging, and type narrowing.
   */
  getType(): 'name' | 'header-name' | 'content' | 'hash' | 'host' | 'url' | 'workflow' | 'targetType' | 'csp-directive' | 'initiator-host' | 'or' | 'and'

  /**
   * Returns the pattern, hashes, or child matchers used by this matcher.
   * - For NameMatcher/ContentMatcher/HeaderNameMatcher: regex pattern string
   * - For HashMatcher: array of authorized hashes with timestamps
   * - For OrMatcher/AndMatcher: array of child matchers
   */
  getPattern(): string | InventoryScriptHashInfo[] | Matcher<T>[]

  /**
   * Returns a human-readable description of this matcher for logging.
   * - For NameMatcher/ContentMatcher/HeaderNameMatcher: shows matcher type and truncated pattern
   * - For HashMatcher: shows hash count
   * - For OrMatcher/AndMatcher: shows child count and logic
   *
   * Example outputs:
   * - "name:/^https:\\/\\/example\\.com\\/script\\.js$/"
   * - "content:/fbq\\('init',/"
   * - "hash:3 authorized hashes"
   * - "or:5 matchers"
   * - "and:3 matchers"
   */
  getDescription(): string

  /**
   * Determines if the given resource matches this matcher's identification criteria.
   *
   * @param resource - The detected resource (script or header) to test
   * @returns true if resource matches, false otherwise
   *
   * Behavior by matcher type:
   * - NameMatcher: Tests resource.name against regex pattern
   * - HeaderNameMatcher: Tests resource.name against regex pattern (case-insensitive)
   * - ContentMatcher: Tests resource.content against regex pattern
   * - HashMatcher: Compares the resource's pre-computed hash; supported for
   *   exact-version identity, though stable name/content/provenance matchers
   *   are preferred for inventory identification
   * - OrMatcher: Returns true if ANY child identifies the resource
   * - AndMatcher: Returns true if ALL children identify the resource
   *
   * Edge cases:
   * - Null/empty resource.name (NameMatcher/HeaderNameMatcher): returns false
   * - Null/empty resource.content (ContentMatcher): returns false
   */
  identify(resource: T): boolean

  /**
   * Determines if the given resource's content is authorized.
   *
   * @param resource - The detected resource (script or header) to authorize
   * @returns AuthorizationResult with authorized flag, optional reason, and metadata path
   *
   * Behavior by matcher type:
   * - NameMatcher: Tests resource.name against regex pattern
   * - HeaderNameMatcher: Tests resource.content against regex pattern (name identifies, value authorizes)
   * - ContentMatcher: Tests resource.content against regex pattern
   * - HashMatcher: Compares the resource's pre-computed SHA-256 hash against authorized hashes
   * - OrMatcher: Returns authorized if ANY child authorizes (first-match-wins)
   * - AndMatcher: Returns authorized if ALL children authorize (short-circuit on failure)
   *
   * Edge cases (evidence-aware, feature 011): every matcher fails secure on
   * its OWN missing evidence —
   * - ContentMatcher/HeaderNameMatcher/CspDirectiveMatcher: null/empty
   *   resource.content → { authorized: false, reason: "content is null or empty" }
   * - ContentMatcher only: when content is null but `contentEvidence` head/tail
   *   windows are present, a `^`-anchored pattern is evaluated against the head
   *   and a `$`-anchored one against the tail — a window MATCH is a sound
   *   accept, a window non-match or non-evaluable pattern fails secure with an
   *   explicit bounded-excerpt reason (never "content is null or empty")
   * - HashMatcher: missing/empty resource.hash → "hash is missing" (content is
   *   not pre-gated: RUM inline observations carry a hash but no content)
   * - HostMatcher/UrlMatcher: missing url; WorkflowMatcher: missing workflowId;
   *   TargetTypeMatcher: missing targetType
   * - InitiatorHostMatcher: string form → missing/unparseable `initiator`
   *   ("initiator is missing or unparseable"); transitive object form →
   *   missing/empty `initiatorChain` with no alternate paths ("initiator chain
   *   is missing"), and a chain ending in an `unknown` hop is judged on its
   *   known prefix only; with `kinds`, a hop of another kind is never
   *   considered and a `document` hop only when bound to `frameUrl` (missing
   *   `frameUrl` → no document hop counts)
   * - OrMatcher/AndMatcher: delegate — no composite content pre-gate; each
   *   child applies its own gate
   * - The matcher's own authorisationInfo.authorised: false always denies
   *   regardless of its pattern (FR-011) — every authorising matcher, leaf or
   *   composite, checks it after its evidence gate ("Top-level authorization
   *   denied: <description>"). Leaves carry their own info as array-syntax
   *   `authoriseWith` elements and composite children.
   *
   * @param options - Opt-in extras. `{ collectTrace: true }` additionally
   *   populates `AuthorizationResult.trace` with the child slots visited, which
   *   the auditor report turns into a JSON pointer into the inventory file.
   *   Tracing never affects the decision. Leaf matchers ignore this entirely —
   *   an implementation may declare fewer parameters.
   */
  authorize(resource: T, options?: AuthorizeOptions): AuthorizationResult

  /**
   * Explain how far an approved value is from a resource this matcher did not
   * identify, for the denial reason only — never consulted for a decision.
   *
   * `OrMatcher` picks an alternative by `identify()`, and a matcher whose
   * `identify()` is as strict as its `authorize()` (CspDirectiveMatcher) is
   * never picked for a changed value, so the denial would only ever say "no
   * child matcher identified the resource". A matcher that can say what moved
   * implements this; `OrMatcher` names its nearest alternative with it.
   *
   * Returns undefined when this matcher has nothing true to say: it does not
   * apply to the resource at all (another CSP directive, a scoping conjunct
   * that does not match), it is not approved (`authorised: false`), or it
   * would identify the resource after all.
   */
  explainMiss?(resource: T): MissExplanation | undefined
}

/**
 * How an approved value differs from a resource, for a denial reason.
 * @see Matcher.explainMiss
 */
export interface MissExplanation {
  /** How many differences there are; the smallest names the nearest alternative. */
  distance: number
  /** What differs, in the words the matcher's own `authorize()` would use. */
  reason: string
}

/**
 * Matcher with optional authorization metadata.
 *
 * This interface extends Matcher to support matchers that carry their own
 * authorization metadata. This is essential for:
 * - Array syntax where each element has its own authorisationInfo
 * - Composite matchers where children have individual authorization metadata
 * - Preserving authorization context through serialization/deserialization
 *
 * All concrete matcher implementations (except HeaderNameMatcher which is only
 * used for identification) can be AuthorisationMatchers.
 *
 * @example
 * // Simple matcher with authorization metadata
 * const matcher = new ContentMatcher(/analytics/, {
 *   description: "Analytics script for conversion tracking",
 *   authorised: true,
 *   date: new Date('2025-10-21')
 * })
 *
 * @example
 * // Composite matcher with metadata at multiple levels
 * const matcher = new OrMatcher([
 *   new HashMatcher([hash1], { description: "Version 1.0", authorised: true, date: ... }),
 *   new HashMatcher([hash2], { description: "Version 2.0", authorised: true, date: ... })
 * ], { description: "Accept either version", authorised: true, date: ... })
 */
export interface AuthorisationMatcher<T extends Matchable = Matchable> extends Matcher<T> {
  /**
   * Optional authorization metadata for this matcher.
   * When present, provides audit trail context for authorization decisions.
   * When absent, matcher is purely structural (e.g., intermediate composite nodes).
   */
  getAuthorisationInfo(): AuthorisationInfo | undefined
}
