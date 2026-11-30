const key = Symbol.for('dsbot.native-adapter-identities.v1')

// 配置中的 provider 名称不能登记身份；只有实际实例构造器调用此函数。
export function markNativeAdapter(adapter) {
  let identities = globalThis[key]
  if (!(identities instanceof WeakSet)) {
    identities = new WeakSet()
    Object.defineProperty(globalThis, key, { value: identities, configurable: false })
  }
  identities.add(adapter)
}
