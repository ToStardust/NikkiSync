import {lstat} from 'node:fs/promises'
import path from 'node:path'
import type {FilePlan,FileResult} from './DeletionQueue.js'

/** Local-only evidence, indexed in the order of the immutable, approved file list. */
export type FileOutcome='unsubmitted'|'uncertain'|'recycled'|'retained'|'changed'|'missing'
const labels:Record<FileOutcome,string>={
  unsubmitted:'未提交',uncertain:'结果待核对',recycled:'已回收',retained:'未回收',changed:'文件已变化',missing:'原位置缺失'
}

export function validationFailure(error:unknown):FileOutcome{
  const code=(error as NodeJS.ErrnoException)?.code
  if(code==='ENOENT'||code==='ENOTDIR')return 'missing'
  return error instanceof Error&&error.message==='changed'?'changed':'unsubmitted'
}

export function describeFiles(files:FilePlan[],outcomes?:FileOutcome[]){
  if(!Array.isArray(outcomes)||outcomes.length!==files.length)return ''
  return files.map((file,index)=>{
    const status=outcomes[index]
    const label=status&&Object.hasOwn(labels,status)?labels[status]:labels.uncertain
    return '\n'+path.basename(path.dirname(file.path))+'/'+path.basename(file.path)+' · '+label
  }).join('')
}

// Bound the uncertain window of a process interruption. Never split one photo's companions.
export function* dispatchGroups<T extends {asset_id:string;plan:string}>(rows:T[]){
  let group:T[]=[],files=0
  const assets=new Set<string>()
  for(const row of rows){
    const count=(JSON.parse(row.plan) as {files:FilePlan[]}).files.length
    if(group.length&&((!assets.has(row.asset_id)&&assets.size>=100)||files+count>1000)){
      yield group
      group=[];files=0;assets.clear()
    }
    group.push(row);assets.add(row.asset_id);files+=count
  }
  if(group.length)yield group
}

export async function absent(file:FilePlan):Promise<boolean>{
  return lstat(file.path).then(()=>false,error=>(error as NodeJS.ErrnoException).code==='ENOENT')
}

/** A missing or malformed reply never proves success, even if the path is now gone. */
export async function reconcileResults(files:FilePlan[],results:FileResult[]){
  const outcomes=new Map<string,FileOutcome>()
  const expected=new Map(files.map(file=>[file.path.toLowerCase(),file]))
  if(!Array.isArray(results)||results.length>expected.size)throw Error('invalid_result')
  for(const result of results){
    if(!result||typeof result.path!=='string'||typeof result.recycled!=='boolean')throw Error('invalid_result')
    const key=result.path.toLowerCase(),file=expected.get(key)
    if(!file||outcomes.has(key))throw Error('invalid_result')
    // Inspect the approved path, never a path from the response.
    const presence=await lstat(file.path).then(stat=>stat.isFile()?'present':'unknown',
      error=>(error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unknown')
    let outcome:FileOutcome='uncertain'
    if(result.recycled&&presence==='missing')outcome='recycled'
    else if(!result.recycled&&presence==='present')outcome=result.reason==='changed'?'changed':'retained'
    outcomes.set(key,outcome)
  }
  for(const key of expected.keys())if(!outcomes.has(key))outcomes.set(key,'uncertain')
  return outcomes
}
