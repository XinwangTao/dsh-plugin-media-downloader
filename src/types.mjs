// Shared shapes, as JSDoc typedefs.
//
// Why JSDoc and not .ts sources: DSH loads `index.js` directly with no build
// step, so the shipped artifact must stay JavaScript. `tsc --noEmit` with
// `checkJs` still enforces strict / noUncheckedIndexedAccess /
// exactOptionalPropertyTypes over these declarations (see tsconfig.json), which
// gives the task's typecheck gate without trading away zero-build loading.
//
// These types describe the *contract* (contracts/resolve-result.schema.json), so
// a drift here shows up as a schema failure in the tests, not just a type error.

/**
 * @typedef {'INVALID_URL'|'NOT_FOUND'|'PRIVATE'|'NETWORK_UNREACHABLE'|'RATE_LIMITED'|'EXTRACTION_FAILED'|'URL_EXPIRED'} ErrorCode
 */

/**
 * @typedef {'measured'|'derived-url'|'provider-metadata'|'unknown'|'not_applicable'} QualitySource
 */

/**
 * How the bytes for a rendition are produced.
 * - `http`         a plain GET of `asset.url`
 * - `ytdlp-merge`  only yt-dlp + ffmpeg can build it (separate video+audio)
 *
 * @typedef {'http'|'ytdlp-merge'} Delivery
 */

/**
 * @typedef {object} Warning
 * @property {string} code
 * @property {string} message
 * @property {string|null} [asset_label]
 */

/**
 * Container probe result (ffprobe), i.e. `measured` evidence.
 *
 * @typedef {object} Measures
 * @property {number|null} width
 * @property {number|null} height
 * @property {number|null} quality
 * @property {string|null} video_codec
 * @property {string|null} audio_codec
 * @property {string|null} container
 * @property {number|null} duration_s
 * @property {number|null} bit_rate
 * @property {boolean} has_audio
 */

/**
 * One rendition of a resolved link (ResolveResult.assets[]).
 *
 * @typedef {object} Asset
 * @property {number|null} quality
 * @property {QualitySource} quality_source
 * @property {string} label
 * @property {string[]} labels
 * @property {string} ext
 * @property {number|null} bytes
 * @property {string} url
 * @property {string} source_url
 * @property {string|null} gateway_url
 * @property {'direct'|'gateway'} via
 * @property {Delivery} delivery
 * @property {string|null} filename
 * @property {string} suggested_filename
 * @property {Record<string,string>} headers
 * @property {boolean} is_hd_hint
 * @property {number|null} label_quality_hint
 * @property {string|null} expires_at
 * @property {number|null} ttl_s
 * @property {Measures|null} measures
 * @property {object|null} verified
 * @property {number} [group] CONTRACT 5.4 resource boundary. Absent means 0
 *   ("the one resource of this result"), so single-resource providers omit it.
 * @property {'main'|'cover'} [role] CONTRACT 5.4.2 UI slot. Absent means "main".
 *   A cover shares its resource's group: `group` says how many things the user
 *   sees, `role` says where each one sits — orthogonal, never merged.
 */

/**
 * One provider attempt, including the ones that never ran.
 *
 * @typedef {object} Attempt
 * @property {string} provider
 * @property {string|null} host
 * @property {string|null} endpoint
 * @property {'ok'|'error'|'skipped'|'unreachable'} outcome
 * @property {string|null} error_code
 * @property {number|null} elapsed_ms
 * @property {string|null} snapshot_ref
 * @property {string|null} note
 * @property {number} [chain_attempt] Which pass of the whole chain wrote this
 *   row (CONTRACT §3.3 "全链失败则重试一次"). Absent means the first pass, so
 *   every single-pass row keeps its exact previous shape.
 */

/** @typedef {'x'|'douyin'|'tiktok'|'unknown'} Platform */

/**
 * The contract's success document.
 *
 * @typedef {object} ResolveResult
 * @property {'resolve-result/v1'} schema_version
 * @property {true} ok
 * @property {string} source_url
 * @property {Platform} platform
 * @property {string|null} id
 * @property {string|null} title
 * @property {string|null} author
 * @property {number|null} duration_s
 * @property {string|null} cover
 * @property {Asset[]} assets
 * @property {string} provider
 * @property {Attempt[]} provider_chain
 * @property {string} resolved_at
 * @property {string|null} expires_at
 * @property {number|null} ttl_s
 * @property {object} [assets_stats]
 * @property {Warning[]} warnings
 */

/**
 * The contract's failure document.
 *
 * @typedef {object} ResolveErrorEnvelope
 * @property {'resolve-error/v1'} schema_version
 * @property {false} ok
 * @property {string} source_url
 * @property {string} failure_stage
 * @property {{code: ErrorCode, message: string, retryable: boolean, hint: string|null, details: object|null}} error
 * @property {Attempt[]} attempts
 * @property {string} failed_at
 */

/**
 * One media request as it was actually issued.
 *
 * @typedef {object} HttpRequestRecord
 * @property {string} url
 * @property {number|null} status
 * @property {number} redirects
 * @property {number|null} range_from
 * @property {string|null} content_range
 * @property {number|null} content_length
 */

/**
 * Audit record for one transfer attempt. Open-ended on purpose: a retry that
 * records wait_ms or xpected/got is more useful than one that hides them.
 *
 * @typedef {object} TransferAttempt
 * @property {number} attempt
 * @property {string} outcome
 * @property {number} [range_from]
 * @property {number} [status]
 * @property {number} [bytes]
 * @property {string} [error]
 * @property {number} [wait_ms]
 * @property {number} [expected]
 * @property {number} [got]
 * @property {number} [bytes_kept]
 * @property {string} [action]
 * @property {string|null} [content_range]
 * @property {number} [exit]
 * @property {boolean} [timed_out]
 * @property {string} [file]
 */

/**
 * Progress notification, throttled by the caller's budget (>=250 ms or 100%).
 *
 * @typedef {object} ProgressEvent
 * @property {string} phase
 * @property {number} [attempt]
 * @property {number} [received]
 * @property {number|null} [total]
 * @property {number|null} [percent]
 * @property {number} [bps]
 * @property {string} [outcome]
 * @property {number} [status]
 * @property {number} [wait_ms]
 * @property {number} [bytes]
 * @property {number} [bytes_kept]
 * @property {number} [expected]
 * @property {number} [got]
 * @property {number} [range_from]
 * @property {string} [format]
 * @property {string} [merge_format]
 */

/**
 * The download engine's outcome. A union rather than one bag of optional
 * fields, so `ok: true` guarantees `sha256`/`bytes` exist.
 *
 * @typedef {object} TransferSuccess
 * @property {true} ok
 * @property {boolean} reused
 * @property {string} path
 * @property {string} part_path
 * @property {number} bytes
 * @property {string} sha256
 * @property {Array<{ext: string|null, name: string, at: number}>} magic
 * @property {boolean} media
 * @property {number|null} http_status
 * @property {string|null} content_type
 * @property {number|null} declared_length
 * @property {HttpRequestRecord[]} requests
 * @property {TransferAttempt[]} attempts
 * @property {ProgressEvent[]} progress
 * @property {number} redirects
 * @property {Measures|null} ffprobe
 * @property {boolean} ffprobe_available
 * @property {string|null} ffprobe_error
 */

/**
 * @typedef {object} TransferFailure
 * @property {false} ok
 * @property {ErrorCode} code
 * @property {string} hint
 * @property {string} message
 * @property {string} failure_stage
 * @property {number} [http_status]
 * @property {boolean} [needs_reparse]
 * @property {string|null} [kept_part]
 * @property {number|null} [resume_from]
 * @property {HttpRequestRecord[]} requests
 * @property {TransferAttempt[]} attempts
 * @property {ProgressEvent[]} [progress]
 */

/** @typedef {TransferSuccess|TransferFailure} TransferResult */

/**
 * yt-dlp knobs. Every path is configuration: a cookie jar is a credential, and
 * ffmpeg lives wherever the user put it.
 *
 * @typedef {object} YtDlpOptions
 * @property {string|undefined} [python]
 * @property {string|undefined} [ffmpegLocation]
 * @property {string|undefined} [cookiesFile]
 * @property {string|undefined} [format]
 * @property {boolean|undefined} [allowMerge]
 * @property {number|undefined} [timeoutMs]
 */

/**
 * Caller-supplied knobs for one transaction (tool args + config merge).
 *
 * Every field is | undefined as well as optional: a caller that forwards a
 * possibly-missing value (quality: opts.quality) is doing the normal thing, and
 * xactOptionalPropertyTypes would otherwise force every call site to spread
 * conditionally for no safety gain.
 *
 * @typedef {object} DownloadInput
 * @property {string|undefined} [url]
 * @property {string|number|undefined} [quality]
 * @property {string|undefined} [outDir]
 * @property {string|undefined} [workspaceRoot]
 * @property {boolean|undefined} [force]
 * @property {string|null|undefined} [replayFile]
 * @property {string|undefined} [probeDir]
 * @property {number|string|undefined} [timeoutMs]
 * @property {number|string|undefined} [downloadTimeoutMs]
 * @property {number|string|undefined} [maxRetries]
 * @property {boolean|undefined} [allowP2]
 * @property {boolean|undefined} [allowP3]
 * @property {boolean|undefined} [persistSnapshots]
 * @property {Record<string, any>|undefined} [config]
 * @property {YtDlpOptions|undefined} [ytdlp]
 * @property {((event: ProgressEvent) => void)|null|undefined} [onProgress]
 * @property {AbortSignal|undefined} [signal]
 * @property {number|undefined} [maxBytes]
 */

/**
 * The normalized form of DownloadInput with every default applied.
 *
 * @typedef {object} ResolvedOptions
 * @property {string} url
 * @property {string|number|undefined} quality
 * @property {string} outDir
 * @property {string} workspaceRoot
 * @property {boolean} force
 * @property {string|null} replayFile
 * @property {string} probeDir
 * @property {number} timeoutMs
 * @property {number} downloadTimeoutMs
 * @property {number} maxRetries
 * @property {number} maxBytes
 * @property {boolean} allowP2
 * @property {boolean} allowP3
 * @property {boolean} persistSnapshots
 * @property {Required<Pick<YtDlpOptions,'allowMerge'>> & YtDlpOptions} ytdlp
 * @property {((event: ProgressEvent) => void)|null} onProgress
 * @property {AbortSignal|undefined} signal
 */

export {};
