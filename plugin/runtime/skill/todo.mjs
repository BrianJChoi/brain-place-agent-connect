// Select local checkbox / Todoist rows before sending only selected text to the place.
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {readConfig,withConnectLock} from '../lib/config.mjs';
import {postForJson} from '../lib/post.mjs';

const safeLine=text=>text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,' ').trim();

export function noteChoices(text) {
  if(typeof text!=='string' || text.length>1024*1024)throw new Error('노트가 너무 커요.');
  return text.split(/\r?\n/).map(line=>/^\s*[-*+]\s+\[ \]\s+(.+?)\s*$/.exec(line)?.[1]).filter(Boolean).map(safeLine).filter(Boolean).map(text=>({text,source:'노트'}));
}
export function todoistChoices(json) {
  const rows=Array.isArray(json)?json:Array.isArray(json?.tasks)?json.tasks:Array.isArray(json?.results)?json.results:[];
  return rows.filter(row=>row && typeof row.content==='string' && row.content.trim()).map(row=>({text:safeLine(row.content),source:'Todoist'})).filter(row=>row.text);
}
export function choose(text,count,max=count) {
  if(!text.trim())return [];
  const parts=text.trim().split(/[\s,]+/);
  if(parts.some(s=>!/^\d+$/.test(s)))throw new Error('번호를 쉼표로 구분해 주세요.');
  const values=parts.map(Number);
  if(values.some(n=>!Number.isSafeInteger(n)||n<1||n>count)||new Set(values).size!==values.length||values.length>max)throw new Error('선택한 번호 또는 개수를 확인해 주세요.');
  return values.map(n=>n-1);
}
export async function runTodo({env=process.env,stdin=process.stdin,stdout=process.stdout,out=s=>stdout.write(s+'\n'),question,load=readFileSync,run=execFileSync,post=postForJson}={}) {
  const config=readConfig(env);
  if(!config?.origin || !config?.token){out('먼저 /place로 이 컴퓨터를 연결해 주세요.');return 1;}
  if(!question && (!stdin.isTTY || !stdout.isTTY)){out(`할 일을 고르려면 직접 연 터미널에서 node ${JSON.stringify(process.argv[1] || 'place.mjs')} todo를 실행해 주세요.`);return 1;}
  const rl=question?null:createInterface({input:stdin,output:stdout});const ask=question??(s=>rl.question(s));
  try {
    const candidates=[];
    const path=(await ask('체크박스를 읽을 노트 경로 (없으면 Enter): ')).trim();
    if(path){try{candidates.push(...noteChoices(load(path,'utf8')));}catch{out('노트를 읽지 못했어요. 아무것도 보내지 않았어요.');return 1;}}
    const answer=(await ask('이 컴퓨터의 Todoist 오늘 목록도 읽을까요? [y/N] ')).trim();
    if(/^y(?:es)?$/i.test(answer)){
      try {const raw=run('td',['task','list','--due','today','--json'],{encoding:'utf8',timeout:10000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});candidates.push(...todoistChoices(JSON.parse(raw)));out('Todoist 오늘 목록에는 연체 항목이 포함될 수 있어요.');}
      catch {out('Todoist 목록을 읽지 못했어요. 로그인과 td 설치를 확인해 주세요.');}
    }
    if(!candidates.length){out('고를 미완료 항목이 없어요.');return 0;}
    candidates.forEach((item,i)=>out(`${i+1}. [${item.source}] ${item.text}`));
    let selected,priority;
    try {selected=choose(await ask('오늘로 가져올 번호(쉼표 구분, Enter는 취소): '),candidates.length,50);if(!selected.length){out('가져오기를 취소했어요.');return 0;}
      const indexes=choose(await ask('이 중 오늘 꼭 할 번호(최대 3개, 없으면 Enter): '),candidates.length,3);
      if(indexes.some(i=>!selected.includes(i)))throw new Error('가져올 항목 중에서만 꼭 할 일을 골라 주세요.');priority=new Set(indexes);
    } catch(err){out(err.message);return 1;}
    const items=selected.map(i=>({text:candidates[i].text,...(priority.has(i)?{priority:true}:{})}));
    const pending=withConnectLock(()=>{
      const current=readConfig(env);
      if(!current || current.origin!==config.origin || current.token!==config.token)return null;
      return post(new URL('/api/agent/todos',config.origin),{items},10000,{Authorization:`Bearer ${config.token}`});
    },env);
    if(!pending){out('선택 중 연결이 바뀌었어요. 아무것도 보내지 않았으니 다시 골라 주세요.');return 1;}
    const answer2=await pending;
    if(answer2.status!==201){out(`가져오지 못했어요${answer2.json?.error?` (${answer2.json.error})`:''}.`);return 1;}
    out(`${items.length}개를 오늘 할 일로 가져왔어요.`);return 0;
  } finally {rl?.close();}
}
