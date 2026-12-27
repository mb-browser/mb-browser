import { describeObjectStoreContract } from '../ports/object-store.contract.js'
import { createMockObjectStore } from './mock-object-store.js'

// 测试用内存实现必须与真实适配器语义一致，否则路由测试测的是另一套行为
describeObjectStoreContract('memory mock', () => ({ store: createMockObjectStore() }))
