export { ApiClient, ApiHttpError, createApiClient, type ApiClientOptions } from './api/client.js'
export {
  configureNetworkRetry,
  DEFAULT_RETRY_DELAYS_MS,
  onNetworkRetry,
  type NetworkRetryEvent,
  type NetworkRetryPhase,
} from './net/retry.js'
export { SyncClient, createSyncClient, type SyncClientOptions } from './sync/client.js'
export { shouldExcludeBrowserSyncPath, BROWSER_SYNC_EXCLUDE_SEGMENTS } from './sync/exclude-paths.js'
export {
  buildBrowserManifest,
  diffManifests,
  type ManifestDiff,
  type BrowserFileEntry,
  type BrowserManifestMap,
} from './sync/browser-manifest.js'
export {
  DELTA_BYTES_FULL_THRESHOLD,
  evaluatePullPlan,
  evaluateUploadPlan,
  FORCE_FULL_BEFORE_MATERIALIZE_BYTES,
  MAX_DELTA_COUNT_SINCE_FULL,
  MAX_DELTA_CHAIN_DEPTH,
  nextPostponeFullDeltasRemaining,
  POSTPONE_FULL_MAX_DELTAS,
  SERVER_MATERIALIZE_MAX_BYTES,
  type PullSyncPlan,
  type UploadSyncPlan,
} from './sync/sync-policy.js'
export {
  executeUploadWithPolicy,
  pullBrowserSync,
  recordPostponeFullBackup,
  resolveUploadPlan,
} from './sync/version-sync.js'
export { loadLocalSyncState, saveLocalSyncState } from './sync/local-sync-state.js'
export {
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type LocaleSource,
  type SettingsStore,
} from './settings/types.js'
export {
  createFileSettingsStoreSync,
  createMemorySettingsStore,
  defaultConfigDir,
  defaultSettingsPath,
  loadFileSettings,
  mergeAppSettings,
  persistFileSettings,
} from './settings/file-store.js'
export { resolveMachineId } from './settings/machine-id.js'
export { createDesktopSettingsStore, type DesktopServerInfo, type DesktopSettingsStore } from './settings/desktop-settings-store.js'
export { probeServer, ServerProbeError, SERVER_PROBE_TIMEOUT_MS, type ServerProbeErrorCode, type ServerProbeResult } from './settings/server-probe.js'
export {
  CLI_SESSION_FILENAME,
  createCliSettingsStore,
  defaultCliSessionPath,
  redactSettings,
  type CliSettingsStore,
} from './settings/cli-session.js'
export {
  resolveNodePlatform,
  type BrowserPlatform,
  BROWSER_PLATFORMS,
} from '@mb-browser/shared'
export {
  resolveLocale,
  resolveLocaleFromLanguages,
  type AppLocale,
} from '@mb-browser/shared'
export {
  createLogger,
  formatLogLine,
  parseLogLevel,
  tryParseLogRecord,
  type LogContext,
  type LogLevel,
  type LogRecord,
  type Logger,
  type LoggerOptions,
} from '@mb-browser/shared'
export {
  createMbRuntime,
  MbRuntimeHolder,
  type CreateMbRuntimeOptions,
  type MbRuntime,
} from './runtime/mb-runtime.js'
export {
  buildCloakBrowserLaunchFields,
  buildLaunchArgs,
  CLOAK_IGNORE_DEFAULT_ARGS,
  resolveLaunchProxy,
  type BrowserLauncher,
  type BrowserSession,
  type CloakBrowserLaunchFields,
  type CloakBrowserProxyOption,
  type LaunchBrowserOptions,
} from './browser/browser-launcher.js'
export {
  isContextOpen,
  settleRestoredSession,
  startBrowserLifecycleWatch,
} from './browser/browser-context-utils.js'
// ADR-020：Browser 扩展物化与上传
export {
  materializeBrowserExtensions,
  pruneExtensionCache,
  EXTENSIONS_SENTINEL,
  EXTENSION_CACHE_MAX_AGE_MS,
  type MaterializeExtensionsInput,
  type PruneExtensionCacheOptions,
} from './browser/extensions-materialize.js'
export {
  uploadBrowserExtensionPackage,
  type UploadExtensionInput,
} from './browser/extensions-upload.js'
export {
  captureSessionDiskFingerprint,
  hasSavedSessionData,
  sessionDiskFingerprintChanged,
  waitForSessionFlushOrProcessExit,
  type SessionDiskFingerprint,
  type SessionFlushWaitResult,
} from './browser/browser-restore.js'
export {
  bootBrowserSession,
  detectEgressCountryCode,
  ensureDefaultSearchProvider,
  markChromiumExitNormal,
  openDefaultStartPage,
  prepareChromiumSessionPrefs,
  resolveSearchRegion,
  type BrowserSessionBootResult,
  type PrepareChromiumSessionPrefsOptions,
  type SearchRegion,
} from './browser/session-boot.js'
export {
  formatSessionPrecheckFailure,
  precheckBrowserSession,
  type SessionPrecheckId,
  type SessionPrecheckItem,
  type SessionPrecheckResult,
} from './browser/session-precheck.js'
export {
  assessForceUploadHint,
  type ForceUploadHint,
  type ForceUploadReason,
} from './browser/force-upload-hint.js'
export {
  buildDefaultSearchPolicies,
  clearChromiumSecurePreferences,
  clearLocalTestSearchPolicies,
  ensureWebDataDefaultSearch,
  managedSearchEngineForRegion,
  prefsHasManagedSearch,
  untrackSecureSearchPreferences,
  writeLocalTestSearchPolicies,
  type ManagedSearchEngine,
} from './browser/chromium-search.js'
export {
  ensureModernBrowserProfile,
  MB_PROFILE_FORMAT,
  MB_PROFILE_FORMAT_FILE,
  type ProfileFormatEnsureResult,
} from './browser/profile-format.js'
export {
  applyPortableAuthToContext,
  MB_COOKIE_PLATFORM_FILE,
  MB_COOKIE_QUARANTINE_DIR,
  planPortableAuth,
  quarantineForeignCookieStore,
  readCookiePlatform,
  writeCookiePlatform,
  type PortableAuthMode,
  type PortableAuthPlan,
} from './browser/portable-auth.js'
export {
  chromiumMajorVersion,
  formatChromiumVersionMismatchError,
  isChromiumProfileNewerThanBinary,
  readProfileLastVersion,
} from './browser/chromium-version-guard.js'
export {
  listProcessPidsByCommandLine,
  resolveMainProcessPidForBrowserDir,
} from './browser/process-query.js'
export {
  BrowserController,
  type BrowserControllerDeps,
  type RunningInstance,
  type StartBrowserOptions,
  type StopInstanceOptions,
  type StopAllInstancesOptions,
  type SyncConflictPolicy,
} from './browser/controller.js'
export {
  DEFAULT_BROWSER_TIMINGS,
  resolveBrowserTimings,
  type BrowserTimings,
} from './browser/timings.js'
export {
  detectSyncConflict,
  pruneToManifest,
  SyncConflictError,
} from './sync/sync-conflict.js'
export { resolveInsideBrowserDir, SyncIntegrityError } from './sync/safe-path.js'
export { SyncPullFailedError } from './sync/sync-pull-error.js'
export { SyncLockKeeper, SyncLockLostError } from './sync/lock-keeper.js'
export { StartCancelledError } from './browser/start-cancelled.js'
export { StopAbandonedError } from './browser/stop-abandoned.js'
export {
  resolveAutoGeoForProxy,
  resolveLaunchConfig,
  resolveLaunchConfigFromApi,
  type ResolveAutoGeoForProxyOptions,
  type ResolveLaunchConfigFromApiOptions,
  type ResolveLaunchConfigInput,
} from './browser/resolve-launch-config.js'
export {
  DEFAULT_PROXY_TEST_PROBE_URLS,
  stopActiveProxyTests,
  testBrowserProxyProfile,
  type TestBrowserProxyProfileInput,
} from './browser/proxy-test.js'
export { GeoResolver, defaultGeoResolver, resolveGeoLookup } from './geo/geo-resolver.js'
export { GeoLookupError, type GeoLookupErrorCode } from './geo/geo-errors.js'
export { fetchThroughProxy, type ProxyFetchOptions } from './geo/proxy-fetch.js'
export { startSyncAgent, type SyncAgentHandle } from './browser/sync-agent.js'
export { syncPhaseLabel, startPhaseLabel, type SyncProgressCallback, type StartProgressCallback } from './browser/sync-progress.js'
export {
  loginWithPassword,
  postSessionRequest,
  SessionLoginError,
  type PostSessionRequestOptions,
  type SessionClientType,
  type SessionLoginOptions,
  type SessionLoginResult,
} from './auth/session-login.js'
export {
  createNodeLoopbackListener,
  fetchOAuthProviders,
  OAUTH_CALLBACK_PATH,
  OAUTH_LOGIN_TIMEOUT_MS,
  OAuthLoginError,
  oauthStateMatches,
  renderOAuthCallbackPage,
  startOAuthLogin,
  type OAuthLocalErrorCode,
  type OAuthLoginResult,
  type OAuthLoopbackListener,
  type OAuthLoopbackResponse,
  type StartOAuthLoginOptions,
  type StartOAuthLoopbackListener,
} from './auth/oauth-login.js'
export {
  createSessionRefreshController,
  decodeAccessTokenExpMs,
  isStoredSessionActive,
  REFRESH_BEFORE_MS,
  refreshSessionTokens,
  resolveExpiresMs,
  resolveLocalExpiresMs,
  SessionExpiredError,
  SessionRefreshController,
  shouldRefreshAccessToken,
  type SessionRefreshDeps,
} from './auth/session-refresh.js'
export {
  stopInstancesForLogout,
  type LogoutStopController,
  type LogoutStopFailure,
  type LogoutStopOutcome,
} from './auth/logout-stop.js'
export { getVersion, MB_BROWSER_VERSION } from './version.js'
export {
  buildCrashReport,
  createCrashReporter,
  sanitizeCrashText,
  CRASH_DEDUP_WINDOW_MS,
  CRASH_MAX_PER_WINDOW,
  CRASH_MESSAGE_MAX_CHARS,
  CRASH_STACK_MAX_CHARS,
  CRASH_WINDOW_MS,
  type CrashEnvironment,
  type CrashInput,
  type CrashReporterOptions,
} from './diagnostics/crash-report.js'
export {
  getTraceContext,
  getTraceId,
  runWithTrace,
  type TraceContext,
} from './diagnostics/trace.js'
export {
  configureCoreLogging,
  coreChild,
  coreLogger,
} from './diagnostics/logger.js'
export {
  detectPlatformSupport,
  evaluatePlatformSupport,
  parseOsRelease,
  type PlatformSupportResult,
  type SupportedPlatformTarget,
  type UnsupportedPlatformReason,
} from './platform/platform-support.js'
export {
  openPackageBrowser,
  PackageLaunchError,
  type OpenPackageBrowserOptions,
  type PackageBrowserHandle,
  type PackageCloseResult,
  type PackageLaunchErrorCode,
  type PackageLaunchPhase,
} from './package/launch.js'
export {
  buildBrowserPackage,
  PackageExportError,
  type BrowserPackageLicenseSnapshot,
  type BrowserPackageRuntimeSnapshot,
  type BuildBrowserPackageInput,
  type BuildBrowserPackageResult,
  type PackageExportErrorCode,
} from './package/export.js'
export {
  createExportRegistry,
  EXPORT_TEMP_PREFIXES,
  sweepStaleExportTempDirs,
  type ExportRegistry,
} from './package/export-cleanup.js'
export {
  exportBrowserPackage,
  getOrphanedPackageLicenseId,
  type ExportBrowserPackageLicenseInput,
  type ExportBrowserPackageOptions,
  type ExportBrowserPackageResult,
  type ExportPackagePhase,
} from './package/export-browser.js'
export {
  BrowserPackageError,
  ensureInstallRoot,
  readBrowserPackageLicenseKey,
  readBrowserPackageManifest,
  resolvePackagePaths,
  resolvePackageRuntime,
  validateBrowserPackageManifest,
  writeBrowserPackageLicenseKey,
  writeBrowserPackageManifest,
  type BrowserPackageErrorCode,
  type BrowserPackagePaths,
} from './package/manifest.js'
export {
  assertLicenseServerAllowed,
  resolveShellLicenseConfig,
  resolveShellPackageRoot,
  resolveShellRuntimeOverrides,
  type ShellLicenseConfig,
} from './package/shell-config.js'
export {
  activatePackageLicense,
  PackageLicenseClientError,
  type ActivatedPackageLicense,
  type ActivatePackageLicenseInput,
  type PackageLicenseClientErrorCode,
} from './package/license.js'
export {
  readPayloadIndex,
  type PayloadSyncResult,
  type PayloadWriteResult,
} from './package/payload.js'
export {
  getMachineFingerprint,
  resolveLegacyMachineFingerprints,
  resolveMachineFingerprint,
  MachineFingerprintError,
  type MachineFingerprintDeps,
  type MachineFingerprintErrorCode,
} from './platform/machine-fingerprint.js'
export {
  pickRendererSettingsUpdate,
  toRendererSettings,
  type RendererSettings,
  type RendererSettingsUpdate,
} from './settings/renderer-view.js'
