import {expect, it, vi} from 'vitest'
import {inventoryBounds} from './commercial-range'
import {POST} from '../../app/api/tunnel/v1/properties/sync/route'
const ctx=vi.hoisted(()=>({auth:vi.fn(),recalc:vi.fn()}))
vi.mock('@/lib/tunnel/auth',()=>({authenticateTunnelRequest:ctx.auth,ensurePropertyUuid:(id:string)=>id}))
vi.mock('@/lib/match/service',()=>({recalculateMatchesForProperty:ctx.recalc}))
const available={status:'disponível',preco:'500000.90'}
const bad=['reservada','vendida','bloqueada'].map(status=>({status,preco:400000}))
it('estoque esgotado, sem preço, informativo e tabela parcial',()=>{
 const empty={priceMin:0,priceMax:0}
 expect(inventoryBounds({units:bad,price:100})).toEqual(empty)
 expect(inventoryBounds({units:[available],commercial_mode:'informativo'})).toEqual(empty)
 expect(inventoryBounds({units:[...bad,available,{status:'disponivel'}]})).toEqual({priceMin:500000.90,priceMax:0})
 expect(inventoryBounds({units:[...bad,available,{...available,preco:520000}]})).toEqual({priceMin:500000.90,priceMax:520000})
})
it('sincronização preserva teto ausente e não transforma teto em piso',async()=>{
 const db={rpc:vi.fn().mockResolvedValue({data:false}),from:vi.fn().mockReturnThis(),select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn().mockResolvedValue({data:null}),upsert:vi.fn().mockResolvedValue({error:null})}
 ctx.auth.mockResolvedValue({db,accountId:'fixture'})
 ctx.recalc.mockResolvedValue({totalLeadsEvaluated:0,strongMatchesCount:0})
 for(const [low,high,expected] of [[400000,null,0],[400000,300000,0],[400000,540000,540000],[0,540000,0]]){
 const request=new Request('https://example.invalid',{method:'POST',body:JSON.stringify({property_id:'p',title:'Teste',neighborhood:'Bessa',price_min:low,price_max:high})})
 expect((await POST(request)).status).toBe(200)
 expect(db.upsert.mock.calls.at(-1)?.[0]).toMatchObject({price_min:low,price_max:expected,status:low?'ativo':'inativo'})
 }
})

import {evaluateMatch} from './engine'
it('teto isolado não habilita recomendação',()=>{
  for(const priceMin of [0,NaN,Infinity,-1]){
    expect(evaluateMatch({} as Parameters<typeof evaluateMatch>[0],
      {priceMin,priceMax:700000} as Parameters<typeof evaluateMatch>[1]).eligible).toBe(false)
  }
})
