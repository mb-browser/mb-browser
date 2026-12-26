import { createRouter, createWebHashHistory } from 'vue-router'
import HomeView from '../views/HomeView.vue'
import LoginView from '../views/LoginView.vue'
import { useAuthStore } from '../stores/auth'

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: LoginView,
      meta: { public: true },
    },
    { path: '/', name: 'home', component: HomeView },
    // 旧设置路由 → home 并打开抽屉
    { path: '/settings', redirect: { name: 'home', query: { settings: '1' } } },
  ],
})

router.beforeEach(async (to) => {
  const auth = useAuthStore()
  if (!auth.hydrated)
    await auth.hydrate()

  if (to.meta.public) {
    if (to.name === 'login' && auth.loggedIn)
      return { name: 'home' }
    return true
  }

  if (!auth.loggedIn) {
    return {
      name: 'login',
      query: { redirect: to.fullPath },
    }
  }

  return true
})
