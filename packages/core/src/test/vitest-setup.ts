import { configureNetworkRetry } from '../net/retry.js'

// 既有用例模拟 5xx / 断网时期望立即失败；默认关闭重试，专门的重试用例自行开启
configureNetworkRetry({ delaysMs: [] })
