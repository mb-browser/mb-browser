export default {
  shell: {
    common: {
      backTop: "回到顶部",
      loading: "加载中...",
      confirm: "确认",
      switch: "切换",
      close: "关闭",
      total: "共 {count} 项",
      reset: "重置",
      clearCache: "清空缓存",
      save: "保存",
      cancel: "取消",
      backHome: "返回首页",
      on: "开",
      off: "关"
    },
    route: {
      home: "首页",
      error: "异常页面",
      forbidden: "403",
      notFound: "404",
      serverError: "500",
      login: "登录",
      loading: "加载中..."
    },
    login: {
      tagline: "多浏览器实例持久化控制平台，可自建部署",
      sourceCode: "源代码",
      signInTitle: "登录控制台",
      username: "账号",
      usernameRequired: "请输入账号",
      password: "密码",
      passwordRequired: "请输入密码",
      submit: "登录",
      success: "登录成功",
      failed: "登录失败",
      or: "或",
      oauth: {
        github: "使用 GitHub 登录",
        processing: "正在完成 GitHub 登录…",
        failed: "第三方登录失败，请重试",
        adminOnly: "管理后台仅限管理员。普通用户请使用桌面客户端登录。",
        adminHint: "管理后台仅限管理员。申请试用请下载桌面客户端，用 GitHub 登录后等待审核。",
        loading: "正在获取登录方式…",
        unavailable: "暂时无法使用 GitHub 登录，请检查网络后重试。",
        retry: "重试"
      },
      download: {
        title: "下载桌面客户端",
        subtitle: "在桌面客户端中用 GitHub 登录，审核通过后即可开始使用。",
        recommended: "推荐",
        platform: {
          macos: "macOS",
          windows: "Windows",
          linux: "Linux"
        },
        arch: {
          macos: "Apple 芯片（arm64）",
          windows: "64 位（x64）",
          linux: "64 位（x64）"
        },
        dmg: "下载 .dmg",
        exe: "下载安装程序",
        appImage: "下载 AppImage",
        deb: "下载 .deb",
        allReleases: "全部版本与更新说明",
        unsignedNote: "安装包暂未签名：macOS 首次打开请右键选择「打开」；Windows 出现 SmartScreen 提示时选择「更多信息 → 仍要运行」。"
      }
    },
    welcome: {
      title: "欢迎使用 MB Browser 管理后台"
    },
    errorPage: {
      forbidden: "抱歉，你无权访问该页面",
      notFound: "抱歉，你访问的页面不存在",
      serverError: "抱歉，服务器出错了"
    },
    navbar: {
      logout: "退出系统",
      openSettings: "打开系统配置"
    },
    notice: {
      tabs: {
        notice: "通知",
        message: "消息",
        todo: "待办"
      },
      empty: {
        notice: "暂无通知",
        message: "暂无消息",
        todo: "暂无待办",
        all: "暂无消息"
      },
      items: {
        messageCommentTitle: "小铭 评论了你",
        messageCommentDescription: "诚在于心，信在于行，诚信在于心行合一。",
        messageCommentTime: "今天",
        messageReplyTitle: "李白 回复了你",
        messageReplyDescription: "长风破浪会有时，直挂云帆济沧海。",
        messageReplyTime: "昨天",
        messageLongTitle: "标题",
        messageLongDescription:
          "请将鼠标移动到此处，以便测试超长的消息在此处将如何处理。本例中设置的描述最大行数为2，超过2行的描述内容将被省略并且可以通过tooltip查看完整内容",
        messageLongTime: "时间",
        todoUrgentTitle: "第三方紧急代码变更",
        todoUrgentDescription:
          "小林提交于 2024-05-10，需在 2024-05-11 前完成代码变更任务",
        todoUrgentExtra: "马上到期",
        todoReleaseTitle: "版本发布",
        todoReleaseDescription: "指派小铭于 2024-06-18 前完成更新并发布",
        todoReleaseExtra: "已耗时 8 天",
        todoFeatureTitle: "新功能开发",
        todoFeatureDescription: "开发多租户管理",
        todoFeatureExtra: "进行中",
        todoTaskTitle: "任务名称",
        todoTaskDescription: "任务需要在 2030-10-30 10:00 前启动",
        todoTaskExtra: "未开始"
      }
    },
    setting: {
      title: "系统配置",
      close: "关闭配置",
      clearCacheHint: "清空缓存并返回登录页",
      overallStyle: "整体风格",
      themeColor: "主题色",
      navigationMode: "导航模式",
      pageWidth: "页宽",
      tabsStyle: "页签风格",
      interfaceDisplay: "界面显示",
      theme: {
        light: "浅色",
        lightTip: "清新启航，点亮舒适的工作界面",
        dark: "深色",
        darkTip: "月光序曲，沉醉于夜的静谧雅致",
        auto: "自动",
        autoTip: "同步时光，界面随晨昏自然呼应"
      },
      navMode: {
        vertical: "左侧菜单，亲切熟悉",
        horizontal: "顶部菜单，简洁概览",
        mix: "混合菜单，灵活多变"
      },
      width: {
        fixed: "固定",
        fixedTip: "紧凑页面，轻松找到所需信息",
        custom: "自定义",
        customTip: "最小1280、最大1600"
      },
      tabs: {
        smart: "灵动",
        smartTip: "灵动标签，添趣生辉",
        card: "卡片",
        cardTip: "卡片标签，高效浏览",
        chrome: "谷歌",
        chromeTip: "谷歌风格，经典美观"
      },
      display: {
        grey: "灰色模式",
        weak: "色弱模式",
        hideTabs: "隐藏标签页",
        hideFooter: "隐藏页脚",
        logo: "Logo",
        tabsPersistence: "页签持久化"
      }
    },
    tags: {
      refresh: "重新加载",
      closeCurrent: "关闭当前标签页",
      closeLeft: "关闭左侧标签页",
      closeRight: "关闭右侧标签页",
      closeOthers: "关闭其他标签页",
      closeAll: "关闭全部标签页",
      fullscreen: "内容区全屏",
      exitFullscreen: "内容区退出全屏"
    },
    search: {
      placeholder: "搜索菜单（支持拼音搜索）",
      empty: "暂无搜索结果",
      history: "搜索历史",
      collect: "收藏",
      collectDraggable: "收藏（可拖拽排序）"
    },
    sidebar: {
      collapse: "点击折叠",
      expand: "点击展开"
    }
  }
}