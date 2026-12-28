import type zh from "./zh";

const en: typeof zh = {
  shell: {
    common: {
      backTop: "Back to top",
      loading: "Loading...",
      confirm: "Confirm",
      switch: "Switch",
      close: "Close",
      total: "Total {count} items",
      reset: "Reset",
      clearCache: "Clear cache",
      save: "Save",
      cancel: "Cancel",
      backHome: "Back to home",
      on: "On",
      off: "Off"
    },
    route: {
      home: "Home",
      error: "Error pages",
      forbidden: "403",
      notFound: "404",
      serverError: "500",
      login: "Sign in",
      loading: "Loading..."
    },
    login: {
      tagline: "A self-hostable control plane for many persistent browser instances.",
      sourceCode: "Source code",
      signInTitle: "Sign in to the console",
      username: "Account",
      usernameRequired: "Please enter your account",
      password: "Password",
      passwordRequired: "Please enter your password",
      submit: "Sign in",
      success: "Signed in successfully",
      failed: "Sign in failed",
      or: "or",
      oauth: {
        github: "Sign in with GitHub",
        processing: "Finishing GitHub sign-in…",
        failed: "Third-party sign-in failed. Please try again.",
        adminOnly: "The admin console is for administrators only. Regular users should sign in with the desktop client.",
        adminHint: "The admin console is for administrators only. To request a trial, download the desktop client, sign in with GitHub and wait for approval.",
        loading: "Loading sign-in options…",
        unavailable: "GitHub sign-in is unavailable right now. Check your connection and try again.",
        retry: "Retry"
      },
      download: {
        title: "Download the desktop client",
        subtitle: "Sign in with GitHub in the desktop client and start once your request is approved.",
        recommended: "Recommended",
        platform: {
          macos: "macOS",
          windows: "Windows",
          linux: "Linux"
        },
        arch: {
          macos: "Apple silicon (arm64)",
          windows: "64-bit (x64)",
          linux: "64-bit (x64)"
        },
        dmg: "Download .dmg",
        exe: "Download installer",
        appImage: "Download AppImage",
        deb: "Download .deb",
        allReleases: "All releases and release notes",
        unsignedNote: "Installers are not code-signed yet: on macOS right-click the app and choose Open the first time; on Windows choose More info → Run anyway if SmartScreen appears."
      }
    },
    welcome: {
      title: "Welcome to MB Browser Admin"
    },
    errorPage: {
      forbidden: "Sorry, you do not have access to this page",
      notFound: "Sorry, the page you visited does not exist",
      serverError: "Sorry, the server encountered an error"
    },
    navbar: {
      logout: "Sign out",
      openSettings: "Open system settings"
    },
    notice: {
      tabs: {
        notice: "Notifications",
        message: "Messages",
        todo: "Tasks"
      },
      empty: {
        notice: "No notifications",
        message: "No messages",
        todo: "No tasks",
        all: "No messages"
      },
      items: {
        messageCommentTitle: "Ming commented on you",
        messageCommentDescription:
          "Honesty lies in the heart and shows in action.",
        messageCommentTime: "Today",
        messageReplyTitle: "Li Bai replied to you",
        messageReplyDescription:
          "A time will come to ride the wind and cleave the waves.",
        messageReplyTime: "Yesterday",
        messageLongTitle: "Title",
        messageLongDescription:
          "Hover here to test how an overlong message is handled. The description is limited to two lines; any extra content is truncated and available in a tooltip.",
        messageLongTime: "Time",
        todoUrgentTitle: "Urgent third-party code change",
        todoUrgentDescription:
          "Submitted by Lin on 2024-05-10; complete the code change before 2024-05-11",
        todoUrgentExtra: "Due soon",
        todoReleaseTitle: "Release",
        todoReleaseDescription:
          "Assign Ming to finish the update and publish before 2024-06-18",
        todoReleaseExtra: "8 days elapsed",
        todoFeatureTitle: "New feature development",
        todoFeatureDescription: "Build multi-tenant management",
        todoFeatureExtra: "In progress",
        todoTaskTitle: "Task name",
        todoTaskDescription: "The task must start before 2030-10-30 10:00",
        todoTaskExtra: "Not started"
      }
    },
    setting: {
      title: "System settings",
      close: "Close settings",
      clearCacheHint: "Clear cache and return to the login page",
      overallStyle: "Overall style",
      themeColor: "Theme color",
      navigationMode: "Navigation mode",
      pageWidth: "Page width",
      tabsStyle: "Tab style",
      interfaceDisplay: "Interface display",
      theme: {
        light: "Light",
        lightTip: "A bright, comfortable workspace",
        dark: "Dark",
        darkTip: "A calm interface for quiet nights",
        auto: "Auto",
        autoTip: "Follows the system appearance"
      },
      navMode: {
        vertical: "Side menu, familiar layout",
        horizontal: "Top menu, compact overview",
        mix: "Mixed menu, flexible layout"
      },
      width: {
        fixed: "Fixed",
        fixedTip: "Compact page for quick scanning",
        custom: "Custom",
        customTip: "Between 1280 and 1600"
      },
      tabs: {
        smart: "Smart",
        smartTip: "Lively tabs with a touch of fun",
        card: "Card",
        cardTip: "Card tabs for efficient browsing",
        chrome: "Google",
        chromeTip: "Classic Google-style tabs"
      },
      display: {
        grey: "Grayscale mode",
        weak: "Color-weak mode",
        hideTabs: "Hide tabs",
        hideFooter: "Hide footer",
        logo: "Logo",
        tabsPersistence: "Persist tabs"
      }
    },
    tags: {
      refresh: "Reload",
      closeCurrent: "Close current tab",
      closeLeft: "Close tabs to the left",
      closeRight: "Close tabs to the right",
      closeOthers: "Close other tabs",
      closeAll: "Close all tabs",
      fullscreen: "Fullscreen content area",
      exitFullscreen: "Exit fullscreen content area"
    },
    search: {
      placeholder: "Search menus (pinyin supported)",
      empty: "No results",
      history: "Search history",
      collect: "Favorites",
      collectDraggable: "Favorites (drag to reorder)"
    },
    sidebar: {
      collapse: "Click to collapse",
      expand: "Click to expand"
    }
  }
};

export default en;