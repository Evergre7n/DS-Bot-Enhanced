// 每条响应都由测试子进程写入真实管道，等写完成回调后才退出。
import { createInterface } from 'node:readline'
const mode=process.env.DSBOT_TEST_DRAIN
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  const send=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n')
  if(method==='initialize') return send({protocolVersion:1})
  if(method==='session/new') return send({sessionId:'fixture'})
  if(process.argv.includes('--print')) {
    if(mode==='empty')process.exit(0)
    const packet={type:'result',subtype:mode==='error'?'error_during_execution':'success',
      is_error:mode==='error',result:mode==='error'?'Fixture error':'ok'}
    process.stdout.write(JSON.stringify(packet)+(mode==='tail'?'':'\n'),e=>process.exit(e?9:0))
    return
  }
  if(method!=='session/prompt') return
  if(mode==='empty') process.exit(0)
  const body=mode==='error'?{error:{code:-32603,message:'Fixture error'}}:
    {result:{stopReason:'end_turn',stamp:mode==='direct'?'直接完成':'核对完成'}}
  const data=JSON.stringify({jsonrpc:'2.0',id,...body})+(mode==='tail'?'':'\n')
  process.stdout.write(data,error=>{
    if(error) process.exit(9)
    process.stderr.write('fixture-written\n',()=>process.exit(0))
  })
})
