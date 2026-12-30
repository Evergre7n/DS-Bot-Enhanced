// 只在本测试夹具第二次回包后暂停读，退出后立即放开。生产程序和其他子进程不使用这个入口。
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const spawn=cp.spawn
cp.spawn=(command,args,opts)=>{
  const child=spawn(command,args,opts)
  if(command!==process.execPath || !process.env.DSBOT_HARNESS_LAUNCHER ||
      args[0]!==process.env.DSBOT_HARNESS_LAUNCHER || process.env.DSBOT_TEST_DRAIN==='direct') return child
  let lines=0
  child.stdout.on('data',chunk=>{
    if(lines<2) {
      lines+=chunk.toString().split('\n').length-1
      if(lines===2) child.stdout.pause()
    } else {
      process.stderr.write('fixture-read\n')
    }
  })
  child.once('exit',()=>{
    process.stderr.write('fixture-exit\n')
    setImmediate(()=>child.stdout.resume())
  })
  return child
}
syncBuiltinESMExports()
