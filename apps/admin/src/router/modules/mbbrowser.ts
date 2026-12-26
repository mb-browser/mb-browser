const Layout = () => import('@/layout/index.vue')

export default {
  path: '/mbbrowser',
  name: 'MbBrowser',
  component: Layout,
  redirect: '/mbbrowser/setup',
  meta: {
    icon: 'ep:monitor',
    title: 'MB Browser',
    titleKey: 'mbbrowser.nav.root',
    rank: 2,
  },
  children: [
    {
      path: '/mbbrowser/setup',
      name: 'MbSetup',
      component: () => import('@/views/mbbrowser/setup.vue'),
      meta: {
        title: '系统配置',
        titleKey: 'mbbrowser.nav.setup',
        roles: ['admin'],
      },
    },
    {
      // ADR-023：当前管理员的第三方登录绑定；从右上角用户菜单进入，不进侧栏
      path: '/mbbrowser/account',
      name: 'MbAccount',
      component: () => import('@/views/mbbrowser/account.vue'),
      meta: {
        title: '账号与登录方式',
        titleKey: 'mbbrowser.nav.account',
        roles: ['admin'],
        showLink: false,
      },
    },
    {
      path: '/mbbrowser/users',
      name: 'MbUsers',
      component: () => import('@/views/mbbrowser/users.vue'),
      meta: {
        title: '用户管理',
        titleKey: 'mbbrowser.nav.users',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/browsers',
      name: 'MbBrowsers',
      component: () => import('@/views/mbbrowser/browsers.vue'),
      meta: {
        title: '浏览器',
        titleKey: 'mbbrowser.nav.browsers',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/messages',
      name: 'MbMessages',
      component: () => import('@/views/mbbrowser/messages.vue'),
      meta: {
        title: '留言',
        titleKey: 'mbbrowser.nav.messages',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/audit',
      name: 'MbAudit',
      component: () => import('@/views/mbbrowser/audit.vue'),
      meta: {
        title: '操作日志',
        titleKey: 'mbbrowser.nav.audit',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/browser-groups',
      name: 'MbBrowserGroups',
      component: () => import('@/views/mbbrowser/browser-groups.vue'),
      meta: {
        title: '分组管理',
        titleKey: 'mbbrowser.nav.browserGroups',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/browser-tags',
      name: 'MbBrowserTags',
      component: () => import('@/views/mbbrowser/browser-tags.vue'),
      meta: {
        title: '标签管理',
        titleKey: 'mbbrowser.nav.browserTags',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/instances',
      name: 'MbInstances',
      component: () => import('@/views/mbbrowser/instances.vue'),
      meta: {
        title: '实例监控',
        titleKey: 'mbbrowser.nav.instances',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/metrics',
      name: 'MbMetrics',
      component: () => import('@/views/mbbrowser/metrics.vue'),
      meta: {
        title: '运行指标',
        titleKey: 'mbbrowser.nav.metrics',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/logs',
      name: 'MbLogs',
      component: () => import('@/views/mbbrowser/logs.vue'),
      meta: {
        title: '日志',
        titleKey: 'mbbrowser.nav.logs',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/cloudflare',
      name: 'MbCloudflare',
      component: () => import('@/views/mbbrowser/cloudflare.vue'),
      meta: {
        title: 'Cloudflare',
        titleKey: 'mbbrowser.nav.cloudflare',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/proxy-profiles',
      name: 'MbProxyProfiles',
      component: () => import('@/views/mbbrowser/proxy-profiles.vue'),
      meta: {
        title: '代理档案',
        titleKey: 'mbbrowser.nav.proxyProfiles',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/package-licenses',
      name: 'MbPackageLicenses',
      component: () => import('@/views/mbbrowser/package-licenses.vue'),
      meta: {
        title: '导出许可',
        titleKey: 'mbbrowser.nav.packageLicenses',
        roles: ['admin'],
      },
    },
    {
      path: '/mbbrowser/geo-templates',
      name: 'MbGeoTemplates',
      component: () => import('@/views/mbbrowser/geo-templates.vue'),
      meta: {
        title: '地理模板',
        titleKey: 'mbbrowser.nav.geoTemplates',
        roles: ['admin'],
      },
    },
  ],
} satisfies RouteConfigsTable