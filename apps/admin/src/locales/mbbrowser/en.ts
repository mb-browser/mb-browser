export default {
  mbbrowser: {
    language: {
      label: "Language",
      zh: "中文",
      en: "English"
    },
    errors: {
      generic: "Something went wrong. Please try again.",
      network: "Network request failed. Check your connection or API URL.",
      server: "Server error. Please try again later.",
      unauthorized: "Your session has expired. Please sign in again.",
      forbidden: "You do not have permission to do that.",
      notFound: "The requested resource was not found.",
      conflict: "The data has changed. Refresh and try again.",
      rateLimited: "Too many requests. Please try again later.",
      validation: "Invalid request parameters.",
      codes: {
        invalid_credentials: "Invalid username or password",
        account_disabled: "Account is disabled",
        unauthorized: "Your session has expired. Please sign in again.",
        forbidden: "You do not have permission to do that.",
        browser_not_found: "Browser not found",
        user_not_found: "User not found",
        invalid_body: "Invalid request parameters",
        bad_request: "Invalid request parameters",
        rate_limited: "Too many requests. Please try again later.",
        account_locked: "Account locked for 30 minutes after too many failed sign-ins. Reset the user's password to unlock it now.",
        browser_in_use: "Browser is running or in use",
        browser_running: "Browser is running",
        sync_in_progress: "A sync is in progress for this browser. Wait for it to finish (or force-release the sync lock) and try again.",
        lock_held: "Browser is controlled by another instance",
        lock_lost: "The sync lock expired. Try again.",
        lock_not_held: "This instance does not hold the sync lock, so sync data cannot be written.",
        instances_running: "Browsers are still running. Stop and sync them before signing out.",
        start_cancelled: "Start was cancelled. Nothing was uploaded.",
        no_lock: "No sync lock is available",
        sync_conflict: "Cloud data changed. Refresh and try again.",
        sync_object_missing: "Sync object missing. Upload again.",
        sync_pull_incomplete: "The last pull of cloud data was interrupted. Local data is incomplete and cannot be uploaded.",
        local_profile_empty: "This machine has no data for this browser. Refused to overwrite the cloud.",
        server_misconfigured: "Server is misconfigured (missing secret). Contact your administrator.",
        staging_missing: "Upload staging file is missing. Upload again.",
        extension_not_allowlisted: "Extension is not allowlisted",
        extension_policy_invalid: "Extension policy is invalid",
        extension_invalid: "Invalid extension package",
        pool_managed_by_admin: "Shared pool is managed by an admin",
        message_not_found: "Message not found",
        invalid_status: "Invalid status",
        invalid_target: "Invalid target",
        invalid_source: "Invalid source",
        instance_not_found: "Instance not found",
        invalid_response: "The server response could not be parsed",
        api_unavailable: "Cannot reach the API. Check your network or API URL.",
        admin_only: "This action is restricted to administrators",
        credentials_required: "Username and password are required",
        refresh_token_required: "Refresh token is required",
        refresh_token_expired: "Session expired. Please sign in again.",
        session_expired: "Session expired. Please sign in again.",
        session_audience_mismatch: "Sign-in audience mismatch",
        password_required: "Password is required",
        current_password_required: "Current password is required",
        password_incorrect: "Current password is incorrect",
        password_too_short: "Password is too short",
        password_whitespace: "Password must not start or end with whitespace",
        password_change_failed: "Failed to change password",
        username_required: "Username is required",
        username_exists: "Username already exists",
        user_create_failed: "Failed to create user",
        user_update_failed: "Failed to update user",
        user_delete_failed: "Failed to delete user",
        cannot_disable_self: "You cannot disable your own account",
        cannot_demote_self: "You cannot demote your own account",
        cannot_delete_self: "You cannot delete your own account",
        package_license_not_found: "Export license not found",
        proxy_profile_not_found: "Proxy profile not found",
        proxy_profile_invalid: "Invalid proxy profile",
        proxy_profile_not_granted: "This proxy profile is not assigned to you; ask an administrator",
        cloudflare_account_not_found: "Cloudflare account not found",
        cloudflare_account_required: "Name, Account ID and Bucket are required",
        cloudflare_r2_prefix_invalid: "R2 prefix may only contain letters, digits, \".\", \"_\", \"-\" and \"/\", with no empty, \".\" or \"..\" segments",
        token_ttl_required: "Token lifetime is required",
        snapshot_max_required: "Snapshot retention count is required",
        ids_required: "Select at least one Browser",
        batch_too_large: "Too many Browsers in one batch",
        bundle_stale: "The cloud bundle is behind the latest version and could not be rebuilt. Sync this Browser once, then retry",
        action_not_allowed: "This batch action is not allowed",
        tag_ids_required: "Select tags",
        group_id_required: "Select a group",
        tag_not_found: "Tag not found",
        tag_invalid: "Invalid tag",
        group_not_found: "Group not found",
        group_invalid: "Invalid group",
        internal_error: "Server error. Please try again later."
      },
      http: {
        "400": "Invalid request parameters",
        "401": "Your session has expired. Please sign in again.",
        "403": "You do not have permission to do that.",
        "404": "The requested resource was not found.",
        "409": "The data has changed. Refresh and try again.",
        "429": "Too many requests. Please try again later.",
        "500": "Server error. Please try again later.",
        "502": "Service temporarily unavailable. Try again later.",
        "503": "Service temporarily unavailable. Try again later."
      }
    },
    nav: {
      root: "MB Browser",
      setup: "Setup",
      users: "Users",
      browsers: "Browsers",
      messages: "Messages",
      audit: "Audit log",
      browserTags: "Browser Tags",
      browserGroups: "Browser Groups",
      instances: "Instances",
      metrics: "Metrics",
      logs: "Logs",
      cloudflare: "Cloudflare",
      geoTemplates: "Geo Templates",
      proxyProfiles: "Proxy Profiles",
      packageLicenses: "Package Licenses"
    },
    account: {
      changePassword: "Change password",
      changePasswordTitle: "Change password",
      currentPassword: "Current password",
      newPassword: "New password",
      confirmPassword: "Confirm password",
      currentPasswordRequired: "Current password is required",
      newPasswordRequired: "New password is required",
      confirmPasswordRequired: "Please confirm your new password",
      passwordMismatch: "Passwords do not match",
      passwordChanged: "Password updated. Please sign in again."
    },
    passwordPolicy: {
      hint: "At least {min} characters, with no leading or trailing whitespace",
      password_required: "Please enter a password",
      password_whitespace: "Password must not start or end with whitespace",
      password_too_short: "Password must be at least {min} characters"
    },
    common: {
      truncatedHint: "Showing only the latest {count} entries; older ones are not listed",
      refresh: "Refresh",
      save: "Save",
      cancel: "Cancel",
      edit: "Edit",
      delete: "Delete",
      add: "Add",
      actions: "Actions",
      status: "Status",
      yes: "Yes",
      no: "No",
      requiredFields: "Name, Account ID, and Bucket are required",
      saveFailed: "Save failed",
      deleteFailed: "Delete failed",
      confirm: "Confirm",
      close: "Close",
      deleted: "Deleted",
      emDash: "—",
      width: "Width",
      height: "Height"
    },
    browsers: {
      title: "Browsers",
      description:
        "Shared browsers. Cloud storage uses the single master R2 account (Setup → Cloudflare).",
      newBrowserName: "New browser name",
      create: "Create",
      loadFailed: "Failed to load browsers",
      createFailed: "Failed to create browser",
      created: "Browser created",
      searchPlaceholder: "Search name / ID / notes / owner",
      filterByGroup: "Filter by group",
      allGroups: "All groups",
      ungroupedOnly: "Ungrouped only",
      filterByTag: "Filter by tag",
      allTags: "All tags",
      filterByOwner: "Filter by owner",
      allOwners: "All owners",
      poolOnly: "Shared pool only",
      clearFilters: "Clear filters",
      groupBrowserCount: "({count})",
      table: {
        name: "Name",
        id: "ID",
        owner: "Owner",
        tags: "Tags",
        notes: "Notes",
        fingerprint: "Fingerprint",
        updated: "Updated"
      },
      actions: {
        browser: "Browser",
        metadata: "Metadata",
        history: "History",
        clone: "Clone",
        owner: "Owner"
      },
      ownerDialog: {
        title: "Owner — {name}",
        hint: "The owner can manage config, deletion, and sharing. The shared pool is visible/usable to all users and manageable by admins only.",
        placeholder: "Select an owner",
        pool: "Shared pool (no owner)",
        runningHint: "Stop the browser (or force-release its lock) before changing ownership.",
        saved: "Ownership updated",
        confirm: "Change the owner of \"{name}\" from \"{from}\" to \"{to}\"? The previous owner loses access immediately.",
        recentAudit: "Recent ownership / sharing operations",
        noAudit: "No operations yet"
      },
      batch: {
        selected: "{count} selected",
        selectAll: "Select all visible",
        clear: "Clear selection",
        tagPlaceholder: "Select tag",
        tagAdd: "Add tag",
        tagRemove: "Remove tag",
        groupPlaceholder: "Set group",
        groupNone: "No group",
        groupSet: "Set group",
        delete: "Delete selected",
        deleteConfirm: "Delete {count} selected browser(s)? This cannot be undone.",
        clone: "Clone selected",
        cloneTitle: "Clone selected",
        clonePrefix: "Clone name prefix (optional)",
        result: "Succeeded {succeeded}, failed {failed}",
        failed: "Batch operation failed",
        detailTitle: "Batch results",
        retryHint: "Per-item results are listed below. Retry only processes failed items again.",
        retryFailed: "Retry failed",
        table: {
          browser: "Browser",
          status: "Result",
          ok: "OK",
          failed: "Failed",
          error: "Reason",
          failedHint: "Operation failed"
        }
      }
    },
    messages: {
      title: "User messages",
      description: "Requests from users about shared-pool or read-only browsers; refreshes every 60 seconds.",
      searchPlaceholder: "Search sender / Browser / body",
      counts: "Open {open} · read {read} · resolved {resolved} (current list)",
      status: "Status",
      all: "All",
      open: "Open",
      read: "Read",
      resolved: "Resolved",
      table: {
        status: "Status",
        from: "From",
        browser: "Browser",
        kind: "Type",
        body: "Message",
        createdAt: "Time",
        actions: "Actions"
      },
      kind: {
        delete: "Delete request",
        edit: "Config request",
        assign: "Assignment request",
        other: "Other"
      },
      markRead: "Mark read",
      markResolved: "Mark resolved",
      reply: "Reply",
      replyTitle: "Reply — {name}",
      replyPlaceholder: "Write a reply to the user…",
      replySend: "Send reply",
      replySending: "Sending…",
      replySuccess: "Reply sent",
      replyBody: "Reply",
      noReply: "No reply",
      noMessages: "No messages",
      loadFailed: "Failed to load messages",
      updated: "Message updated",
      refreshHint: "Auto-refreshes every 60 seconds"
    },
    audit: {
      title: "Audit log",
      description: "Ownership, sharing, and lifecycle operations (create / delete / clone), including snapshots for deleted browsers and users.",
      action: "Action",
      allActions: "All actions",
      source: "Source",
      allSources: "All sources",
      sources: {
        access: "Ownership / lifecycle",
        metadata: "Metadata",
        config: "Config",
        sync: "Sync / locks / takeover"
      },
      browserId: "Browser ID",
      browserIdPlaceholder: "Filter by exact Browser ID",
      refresh: "Refresh",
      table: {
        time: "Time",
        action: "Action",
        actor: "Actor",
        target: "Ownership change",
        browser: "Browser",
        details: "Details"
      },
      actions: {
        create: "Create",
        delete: "Delete",
        clone: "Clone",
        assign: "Assign",
        revoke: "Revoke",
        transfer: "Transfer",
        share: "Share",
        unshare: "Unshare",
        owner_user_deleted: "User deleted → pool",
        proxy_credentials_read: "Proxy credentials read",
        metadata_update: "Metadata update",
        browser_config_update: "Config update",
        browser_clone: "Clone metadata",
        upload: "Upload",
        download: "Download",
        sync_fail: "Sync failure",
        lock_acquire: "Lock acquire",
        lock_release: "Lock release",
        lock_steal: "Steal stale lock",
        lock_force_release: "Force release lock",
        conflict_overwrite: "Conflict overwrite",
        materialize_fail: "Materialize failure",
        takeover_requested: "Takeover requested",
        takeover_approved: "Takeover approved",
        takeover_declined: "Takeover declined",
        force_takeover: "Force takeover"
      },
      deletedBrowser: "Deleted",
      noEntries: "No audit entries",
      loadFailed: "Failed to load audit log",
      viewDetails: "View",
      detailsTitle: "Audit details",
      detailsHint: "Copies the complete API record for support.",
      copyDetails: "Copy details",
      detailsCopied: "Details copied",
      detailsCopyFailed: "Copy failed"
    },
    browserClone: {
      title: "Clone browser — {name}",
      description:
        "Creates a new browser with a unique ID. Copies the latest cloud bundle and resets sync head. Source browser is unchanged. Stop all running instances on the source first.",
      submit: "Clone",
      success: "Browser cloned",
      failed: "Clone failed",
      createdId: "New browser id prefix: {id}…",
      fields: {
        name: "New name",
        namePlaceholder: "Optional; defaults to “{source} (clone)”",
        targetPlatform: "Target platform tag",
        copyConfig: "Copy launch config",
        copyConfigHint: "Proxy, geo, UA, viewport, and fingerprint from source"
      },
      platforms: {
        darwin: "macOS",
        win32: "Windows",
        linux: "Linux"
      }
    },
    browserDialog: {
      title: "Browser config — {name}",
      tabs: {
        config: "Config",
        audit: "Audit log (all users)"
      },
      fields: {
        userAgent: "User agent",
        fingerprintSeed: "Fingerprint seed",
        proxy: "Proxy",
        proxyServer: "Proxy server",
        proxyProfile: "Proxy profile",
        proxyUsername: "Proxy username",
        proxyPassword: "Proxy password",
        proxyBypass: "Proxy bypass",
        geoMode: "Geo mode",
        lookupTemplate: "Lookup template",
        timezone: "Timezone",
        locale: "Locale",
        humanize: "Humanize",
        viewport: "Viewport",
        configVersion: "Config version"
      },
      placeholders: {
        proxyServer: "http://host:8080",
        keepProxyPassword: "Leave blank to keep current",
        optional: "Optional",
        defaultTemplate: "Default template",
        timezone: "America/New_York",
        locale: "en-US"
      },
      options: {
        geoAutoLookup: "Auto lookup (via proxy)",
        geoManual: "Manual timezone/locale",
        geoCloakbrowser: "CloakBrowser GeoIP"
      },
      clearSavedPassword: "Clear saved password",
      defaultLabel: "(default)",
      versionUpdated: "v{version} · updated {time}",
      savedVersion: "Saved (config v{version})",
      loadFailed: "Failed to load browser config",
      saveFailed: "Save failed",
      audit: {
        time: "Time",
        user: "User",
        userId: "User ID",
        changed: "Changed",
        client: "Client",
        instance: "Instance",
        empty: "No audit entries for this browser."
      }
    },
    browserMetadataDialog: {
      title: "Browser metadata — {name}",
      tabs: {
        metadata: "Metadata",
        audit: "Audit log (all users)"
      },
      fields: {
        notes: "Notes",
        group: "Group",
        tags: "Tags"
      },
      placeholders: {
        notes: "CF account hints, client notes, etc.",
        group: "Select group (optional)",
        tags: "Select tags"
      },
      updatedAt: "Updated {time}",
      loadFailed: "Failed to load metadata",
      saveFailed: "Save failed",
      saved: "Metadata saved",
      audit: {
        time: "Time",
        user: "User",
        changed: "Changed",
        client: "Client",
        instance: "Instance",
        empty: "No metadata changes recorded yet."
      }
    },
    geoTemplates: {
      title: "Geo Lookup Templates",
      description:
        "IP lookup providers used by Desktop/CLI for auto_lookup geo mode. Fetched through the browser proxy on Start.",
      addTemplate: "Add Template",
      loadFailed: "Failed to load templates",
      updated: "Template updated",
      created: "Template created",
      saveFailed: "Save failed",
      deleteConfirm: "Delete \"{name}\"?",
      table: {
        name: "Name",
        id: "ID",
        url: "URL",
        method: "Method",
        default: "Default"
      },
      dialog: {
        addTitle: "Add Geo Template",
        editTitle: "Edit Geo Template",
        id: "ID",
        idPlaceholder: "Optional custom ID (UUID if empty)",
        name: "Name",
        namePlaceholder: "ipinfo.io (default)",
        url: "URL",
        urlPlaceholder: "https://ipinfo.io/json",
        method: "Method",
        default: "Default",
        headersJson: "Headers JSON",
        fieldMapJson: "Field map JSON",
        fieldMapHint:
          "Dot paths from the response data node (not regex). Map each key to a path, e.g. timezone → timezone, latitude → latitude. Optional response. prefix (e.g. response.data.timezone).",
        responseDataPath: "Response data path",
        responseDataPathPlaceholder: "data",
        successCodePath: "Success code path",
        successCodePathPlaceholder: "code",
        successCodeValue: "Success code value",
        successCodeValuePlaceholder: "200",
        localeMapJson: "Locale map JSON"
      },
      jsonErrors: {
        mustObject: "{label} must be a JSON object",
        invalidJson: "Invalid {label} JSON",
        fieldMap: "field_map",
        localeMap: "locale_map",
        headers: "headers"
      }
    },
    proxyProfiles: {
      title: "Proxy Profiles",
      description:
        "Proxy egress (HTTP/SOCKS, or nodes such as VLESS translated by the local core). A profile is visible to administrators only until it is assigned; an assigned user can see it and bind it in Browser settings. One profile per Browser.",
      addProfile: "Add Profile",
      loadFailed: "Failed to load proxy profiles",
      updated: "Proxy profile updated",
      created: "Proxy profile created",
      saveFailed: "Save failed",
      deleteConfirm: "Delete \"{name}\"? Bound Browsers will be unbound and its assignments removed.",
      table: {
        name: "Name",
        kind: "Kind",
        endpoint: "Endpoint",
        secret: "Secret",
        updatedAt: "Updated"
      },
      grants: {
        action: "Assign",
        title: "Assign proxy profile \"{name}\"",
        description:
          "Assigned users can bind this profile to Browsers they manage. Administrators are not restricted and need no assignment.",
        revokeNote:
          "After an assignment is revoked, Browsers already bound to this profile can still be started (each credential read is recorded in the operations log), but the user can no longer bind it to another Browser.",
        users: "Assigned to",
        usersPlaceholder: "Select users",
        noUsers: "There are no regular users to assign",
        current: "Current assignments",
        none: "Not assigned to anyone yet",
        grantedBy: "Assigned by {by} on {at}",
        loadFailed: "Failed to load assignments",
        saved: "Assignments updated",
        unchanged: "No changes to assignments",
        saveFailed: "Failed to save assignments; the list was reloaded"
      },
      kind: {
        endpoint: "HTTP/SOCKS proxy",
        core: "Local core node"
      },
      protocols: {
        vless: "VLESS",
        vmess: "VMess",
        trojan: "Trojan",
        ss: "Shadowsocks",
        hysteria2: "Hysteria2"
      },
      dialog: {
        addTitle: "Add Proxy Profile",
        editTitle: "Edit Proxy Profile",
        name: "Name",
        namePlaceholder: "e.g. Japan-01",
        kind: "Kind",
        kindHint:
          "endpoint = HTTP/SOCKS proxy; core = share link translated by the Desktop local core (v1 supports VLESS).",
        server: "Proxy server",
        serverPlaceholder: "http://host:8080 or socks5://host:1080",
        username: "Username",
        password: "Password",
        bypass: "Bypass",
        protocol: "Protocol",
        link: "Share link",
        linkPlaceholder: "vless://uuid@host:443?security=reality&...#name",
        linkHint: "The link contains credentials: stored encrypted and never logged.",
        inputMode: "Input",
        modeLink: "Share link",
        modeYaml: "Plain fields (node YAML)",
        yamlLabel: "Node YAML",
        yamlPlaceholder: `- name: node-1
  type: vless
  server: 1.2.3.4
  port: 443
  uuid: 00000000-0000-4000-8000-000000000000
  tls: true
  network: ws
  ws-opts:
    path: /path
    headers:
      Host: example.com`,
        yamlHint:
          "Paste one proxy from `proxies`; only whitelisted fields (server/port/uuid/tls/ws/reality) are kept, the raw YAML is never stored.",
        yamlRequired: "Paste the node YAML",
        yamlErrors: {
          invalid: "YAML parse failed",
          notObject: "No node object found",
          notVless: "Only vless nodes are supported (got {type})",
          missingFields: "Node is missing server/port/uuid"
        },
        nameRequired: "Name is required",
        serverRequired: "Proxy server is required",
        linkRequired: "Share link is required"
      }
    },
    browserTags: {
      title: "Browser Tags",
      description:
        "Fixed tag vocabulary for Browsers. Users assign tags from this list; they cannot create custom tags.",
      addTag: "Add Tag",
      loadFailed: "Failed to load tags",
      updated: "Tag updated",
      created: "Tag created",
      deactivated: "Tag deactivated",
      deleteConfirm:
        "Soft-delete tag \"{label}\"? It is assigned to {count} browser(s). Existing assignments are kept but the tag cannot be selected again.",
      table: {
        slug: "Slug",
        label: "Label",
        color: "Color",
        sort: "Sort",
        browserCount: "Browsers",
        active: "Active"
      },
      dialog: {
        addTitle: "Add Tag",
        editTitle: "Edit Tag",
        slug: "Slug",
        slugPlaceholder: "prod-team",
        slugImmutable: "Slug cannot be changed after creation.",
        label: "Label",
        labelPlaceholder: "Production team",
        color: "Color",
        colorPlaceholder: "#336699 (optional)",
        sortOrder: "Sort order",
        active: "Active"
      }
    },
    browserGroups: {
      title: "Browser Groups",
      description:
        "Organize browsers into groups. Users assign a browser to one group via metadata.",
      addGroup: "Add Group",
      loadFailed: "Failed to load groups",
      updated: "Group updated",
      created: "Group created",
      deleted: "Group deleted",
      deleteConfirm:
        "Delete group \"{name}\"? {count} browser(s) in this group will become ungrouped.",
      table: {
        name: "Name",
        description: "Description",
        sort: "Sort",
        browserCount: "Browsers",
        updated: "Updated"
      },
      dialog: {
        addTitle: "Add Group",
        editTitle: "Edit Group",
        name: "Name",
        namePlaceholder: "Production",
        description: "Description",
        descriptionPlaceholder: "Optional notes",
        sortOrder: "Sort order"
      }
    },
    browserSnapshots: {
      title: "History — {name}",
      description:
        "Point-in-time cloud bundles. Restore replaces the cloud head with a full sync from the snapshot. Stop all instances first.",
      createManual: "Create snapshot from current bundle",
      loadFailed: "Failed to load snapshots",
      createFailed: "Failed to create snapshot",
      restore: "Restore",
      restoreConfirm: "Restore this snapshot to cloud? This replaces the current cloud bundle head.",
      restored: "Cloud restore started",
      restoreFailed: "Restore failed",
      deleteConfirm: "Delete this snapshot permanently?",
      deleted: "Snapshot deleted",
      deleteFailed: "Delete failed",
      created: "Snapshot created",
      empty: "No snapshots yet. Snapshots are created after each successful sync, or manually from the current bundle.",
      table: {
        created: "Created",
        size: "Size",
        id: "Snapshot ID"
      }
    },
    cloudflare: {
      title: "Cloudflare Accounts",
      description:
        "Master R2 metadata and credentials (server-side). Clients fetch config via API and upload directly to R2.",
      addAccount: "Add Account",
      loadFailed: "Failed to load accounts",
      updated: "Account updated",
      created: "Account created",
      deleteConfirm: "Delete \"{name}\"?",
      table: {
        name: "Name",
        accountId: "Account ID",
        bucket: "Bucket",
        prefix: "Prefix",
        default: "Default",
        mode: "Mode",
        status: "Status"
      },
      mode: {
        workerProxy: "Worker proxy",
        directR2: "Direct R2"
      },
      statuses: {
        active: "Active",
        disabled: "Disabled"
      },
      dialog: {
        addTitle: "Add Cloudflare Account",
        editTitle: "Edit Cloudflare Account",
        name: "Name",
        namePlaceholder: "Primary CF account",
        accountId: "Account ID",
        accountIdPlaceholder: "Cloudflare account ID",
        r2Bucket: "R2 Bucket",
        r2BucketPlaceholder: "mb-browsers",
        r2Endpoint: "R2 Endpoint",
        r2EndpointPlaceholder: "https://<account_id>.r2.cloudflarestorage.com",
        r2Prefix: "R2 Prefix",
        r2PrefixPlaceholder: "browsers/",
        accessKeyId: "Access Key ID",
        accessKeyIdPlaceholder: "R2 API token access key",
        secretAccessKey: "Secret Access Key",
        secretAccessKeyPlaceholder: "Leave blank to keep unchanged",
        default: "Default",
        workerProxy: "Worker Proxy",
        workerProxyHint: "Local dev fallback via Worker R2 binding"
      }
    },
    setup: {
      title: "System Setup",
      description:
        "Verify API, D1, R2, and Cloudflare configuration before production use.",
      loadFailed: "Failed to load setup status",
      saveFailed: "Failed to save session settings",
      saved: "Session settings saved",
      alertReady: "System ready",
      alertReadyWithOne: "Core system ready, 1 item to address",
      alertReadyWithWarnings: "Core system ready, {count} items to address",
      alertIncomplete: "Setup incomplete",
      checkLabels: {
        d1: "D1 database",
        migrations: "D1 migrations (cloudflare_accounts)",
        r2_binding: "R2 binding (Worker)",
        cf_default: "Default Cloudflare account",
        r2_direct: "Direct R2 upload",
        admin_user: "Admin user",
        encryption_key: "CONFIG_ENCRYPTION_KEY",
        jwt_secret: "JWT_SECRET",
        license_secrets: "Package license secrets",
        proxy_secret: "Admin proxy client IP (PROXY_SHARED_SECRET)",
        d1_backup: "D1 backup freshness"
      },
      checkMessages: {
        d1_ok: "Connection OK",
        d1_failed: "Database connection failed",
        migrations_ok: "Migration tables readable",
        migrations_failed: "Migrations incomplete or table missing",
        admin_user_ok: "{count} user(s)",
        admin_user_missing: "No admin yet; sign in once to create one",
        admin_user_no_initial_password: "No users and INITIAL_ADMIN_PASSWORD is not set; upload that secret, then sign in",
        admin_user_initial_password_too_short: "INITIAL_ADMIN_PASSWORD is shorter than {min} characters, so no admin was created; upload a longer one",
        admin_user_failed: "Failed to read users",
        cf_account_missing: "Configure it in Admin → Cloudflare",
        cf_account_inactive: "Account \"{name}\" is {status}",
        cf_account_ok: "{name}",
        r2_binding_ok: "Read/write OK",
        r2_binding_read_failed: "Write succeeded but read failed",
        r2_binding_failed: "R2 binding unavailable",
        r2_direct_no_account: "No default Cloudflare account",
        r2_direct_worker_proxy: "Using Worker proxy; add Direct R2 before high-volume production uploads",
        r2_direct_missing_keys: "Set R2 Access Key/Secret on the default Cloudflare account",
        r2_direct_no_encryption: "CONFIG_ENCRYPTION_KEY is not configured",
        r2_direct_ok: "Presigned upload via \"{name}\"",
        encryption_key_ok: "Configured",
        encryption_key_missing: "Not configured",
        encryption_key_placeholder: "Still using the development placeholder",
        jwt_secret_ok: "Configured",
        jwt_secret_missing: "Not configured; auth endpoints return 503",
        jwt_secret_placeholder: "Still using the development placeholder",
        jwt_secret_dev_default: "Local dev: using built-in dev secret",
        license_secrets_ok: "Configured",
        license_secrets_missing: "Missing: {names}",
        proxy_secret_ok: "Configured and matching",
        proxy_secret_worker_missing: "PROXY_SHARED_SECRET is not set on the Worker: sign-ins through Admin may share one rate-limit bucket (not blocking)",
        proxy_secret_pages_mismatch: "PROXY_SHARED_SECRET is missing on Pages or differs from the Worker: redeploy Admin with the same value",
        backup_ok: "{at}",
        backup_missing: "No backup yet (run Cron or click Run backup now)",
        backup_failed: "Last backup failed or is incomplete ({at})",
        backup_stale: "Last backup is older than 48h ({at})"
      },
      table: {
        status: "Status",
        check: "Check",
        details: "Details",
        ok: "OK",
        pending: "Action needed",
        fail: "FAIL"
      },
      token: {
        title: "Session & Token",
        save: "Save",
        tokenLifetime: "Token lifetime (hours)",
        sessionMaxAge: "Maximum session age (days)",
        sessionMaxAgeHint: "Tokens renew automatically while in use, but users must sign in again after this many days.",
        currentTtl: "Current TTL",
        currentTtlSeconds: "{seconds} seconds",
        ttlHint:
          "Max {maxHours} hours. One active session per user; a new sign-in revokes the previous token (admin and client)."
      },
      backup: {
        title: "D1 backup",
        description:
          "Daily Cron dumps metadata tables to R2 (backups/d1/). Password hashes are included — same ACL as browser data.",
        lastLabel: "Last D1 backup:",
        never: "Never",
        ok: "OK",
        failed: "Failed",
        summary: "{at} ({ok})",
        runNow: "Run backup now",
        ran: "Backup written to {prefix}",
        runFailed: "Backup failed"
      },
      snapshot: {
        title: "History retention",
        maxCount: "Snapshot max count per browser",
        hint: "Keep between {min} and {max} snapshots per browser. Older entries are pruned automatically.",
        save: "Save",
        saved: "Snapshot retention saved",
        saveFailed: "Failed to save snapshot retention"
      },
      nextSteps: {
        title: "Next steps if checks fail",
        d1: "D1 / migrations: {cmd}",
        cloudflare: "Cloudflare account: Admin → Cloudflare",
        secrets: "Production secrets: see {doc}",
        directR2: "Direct R2 test: {cmd}"
      }
    },
    instances: {
      refresh: "Refresh",
      autoRefresh: "Auto-refresh every 10s",
      loadFailed: "Failed to load instances",
      locksTitle: "Cloud locks",
      instancesTitle: "Instances",
      forceRelease: "Force release",
      forceReleaseConfirm: "Force-release the cloud lock on “{name}”? Holder {holder} will hit a conflict on its next upload and must choose keep-cloud or fork.",
      released: "Released the cloud lock on “{name}”",
      noLock: "This browser has no lock",
      holderChanged: "The lock on “{name}” just changed hands, so nothing was released. The list has been refreshed; check it before trying again.",
      releaseFailed: "Failed to release the lock",
      staleTag: "Offline",
      onlineTag: "Online",
      table: {
        browserId: "Browser ID",
        machine: "Machine",
        platform: "Platform",
        status: "Status",
        lastHeartbeat: "Last heartbeat",
        lockBrowser: "Browser",
        lockHolder: "Holder instance",
        lockMachine: "Holder machine",
        lockHeartbeat: "Holder heartbeat",
        lockExpires: "Lock expires",
        lockState: "State",
        actions: "Actions"
      },
      statuses: {
        starting: "Starting",
        running: "Running",
        stopping: "Stopping",
        syncing: "Syncing",
        stopped: "Stopped",
        error: "Error"
      },
      platforms: {
        darwin: "macOS",
        win32: "Windows",
        linux: "Linux"
      }
    },
    metrics: {
      title: "Observability metrics",
      description:
        "Minimal runtime aggregates for active instances, stale heartbeats, sync failures, and D1 backup status.",
      viewErrorLogs: "View 24h error logs",
      loadFailed: "Failed to load metrics",
      table: {
        metric: "Metric",
        value: "Value"
      },
      fields: {
        activeInstanceCount: "Active instances",
        staleHeartbeatCount: "Stale heartbeats (>2m)",
        syncFailCount24h: "Sync failures (24h)",
        errorCount24h: "Error logs (24h)",
        syncSessionP50: "Sync session duration P50",
        syncSessionP95: "Sync session duration P95",
        syncSessionCount: "Sync session samples",
        lastD1BackupAt: "Last D1 backup at",
        lastD1BackupOk: "Last D1 backup ok"
      },
      topErrors: {
        title: "Top errors (24h)",
        event: "Event",
        count: "Count",
        empty: "No error logs"
      }
    },
    logs: {
      title: "Worker logs",
      description: "Browse recent warn/error (and optional info) logs persisted from the API Worker.",
      loadFailed: "Failed to load logs",
      loadMore: "Load more",
      viewCtx: "View",
      ctxTitle: "Log context",
      viewDetail: "Details",
      detailTitle: "Log details",
      traceCopied: "traceId copied",
      copyFailed: "Copy failed",
      timelineOpen: "View trace timeline",
      timelineTitle: "Trace timeline ({trace})",
      timelineEmpty: "No other records for this trace",
      timelineTruncated: "Showing the first 200 records; refine filters to see more.",
      timelineFailed: "Failed to load trace timeline",
      timelineStatus: "status",
      timelineDuration: "{value} ms",
      levels: {
        debug: "Debug",
        info: "Info",
        warn: "Warning",
        error: "Error"
      },
      filters: {
        level: "Level",
        allLevels: "All levels",
        event: "Event",
        traceId: "Trace ID",
        userId: "User ID",
        browserId: "Browser ID",
        q: "Search message",
        apply: "Apply",
        timeRangeFrom: "From {from}",
        timeRangeTo: "Until {to}",
        timeRangeBetween: "{from} to {to}",
        clearTimeRange: "Clear time range"
      },
      table: {
        ts: "Time",
        level: "Level",
        event: "Event",
        name: "Logger",
        msg: "Message",
        traceId: "Trace",
        userId: "User ID",
        browserId: "Browser ID",
        details: "Details"
      },
      archives: {
        title: "Archives",
        description: "Monthly R2 archives (jsonl.gz). Hot logs retain ~45 days; cold archives 12 months.",
        loadFailed: "Failed to load archives",
        downloadFailed: "Failed to download archive",
        download: "Download",
        month: "Month",
        key: "Object key",
        size: "Size",
        actions: "Actions",
        run: "Archive previous month",
        runOk: "Archived {yyyyMm} ({count} rows)",
        runFailed: "Archive run failed"
      },
      clientLogs: {
        title: "Client diagnostics",
        description: "Logs zipped and uploaded after a Desktop crash, only after explicit user opt-in (R2, 30-day retention; no profile, cookies, or tokens).",
        loadFailed: "Failed to load diagnostics bundles",
        downloadFailed: "Failed to download diagnostics bundle",
        uploadedAt: "Uploaded at",
        reason: "Reason",
        userId: "User ID",
        machineId: "Machine ID",
        appVersion: "App version",
        size: "Size",
        actions: "Actions",
        download: "Download",
        empty: "No client diagnostics yet"
      }
    },
    users: {
      title: "Users",
      description:
        "Admins manage data in this console. Regular users sign in on the desktop client to read config and run browsers.",
      addUser: "Add user",
      loadFailed: "Failed to load users",
      updated: "User updated",
      created: "User created",
      requiredUserPass: "Username and password are required",
      toggleConfirm: "{action} user \"{username}\"?",
      toggled: "User {action}d",
      deleteConfirm: "Delete user \"{username}\"? This cannot be undone.",
      deleted: "User deleted",
      actions: {
        disable: "disable",
        enable: "enable",
        disableLabel: "Disable",
        enableLabel: "Enable"
      },
      roles: {
        admin: "Admin",
        user: "User"
      },
      statuses: {
        active: "Active",
        disabled: "Disabled"
      },
      table: {
        username: "Username",
        nickname: "Nickname",
        role: "Role",
        status: "Status",
        created: "Created"
      },
      dialog: {
        addTitle: "Add user",
        editTitle: "Edit user",
        username: "Username",
        password: "Password",
        passwordPlaceholder: "Leave blank to keep current password",
        nickname: "Nickname",
        role: "Role",
        status: "Status"
      }
    },
    packageLicenses: {
      title: "Package Licenses",
      description: "Server-side licenses for exported single-browser apps: launch limit, expiry, machine binding and revocation. License decisions only; no browser data is read.",
      browserFilter: "Filter by Browser ID",
      allStatuses: "All statuses",
      summary: "{total} license(s), {remaining} launch(es) remaining",
      packageId: "Package ID",
      browserId: "Browser ID",
      mode: "Mode",
      launches: "Used / limit",
      expiresAt: "Expires",
      activations: "Activations",
      lastLaunchAt: "Last launch",
      viewActivations: "Activations",
      viewLaunches: "Launches",
      resetMachine: "Reset machine",
      revoke: "Revoke",
      loadFailed: "Failed to load licenses",
      revokeConfirm: "Revoking {packageId} stops all future launches of the exported app. Continue?",
      revoked: "License revoked",
      resetMachineConfirm: "Reset the machine binding for {packageId}? The next activation can bind a new machine.",
      resetMachineDone: "Reset {count} machine binding(s)",
      activationsTitle: "Activations — {packageId}",
      launchesTitle: "Launches — {packageId}",
      machineLabel: "Machine",
      machineHash: "Machine hash",
      firstSeenAt: "First seen",
      lastSeenAt: "Last seen",
      granted: "Granted",
      countAfter: "Count after",
      issuedAt: "Issued at",
      leaseExpiresAt: "Lease expires",
      ip: "IP",
      status: {
        active: "Active",
        exhausted: "Exhausted",
        expired: "Expired",
        revoked: "Revoked"
      }
    }
  }
}
