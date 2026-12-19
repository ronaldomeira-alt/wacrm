import {describe,it,expect,vi} from 'vitest';
import {containsInformative,restrictedContent} from './offer-guard';
vi.mock('@/lib/push/admin-client',()=>({supabaseAdmin:()=>({rpc:async()=>({error:'offline'})})}));
const row={id:'dev-386a5440ead832f5',pid:'0418c9bf-0000-426c-a1b2-c3d4e5f60000',names:['Samá Hills','Antigo título']};
describe('Envio comercial',()=>{
  it.each([row.id,row.pid,'Sama_Hills','Oferta em Samá Hills!','Antigo titulo', {url:'https://livvy.com.br/imovel/'+row.id}])('bloqueia referência %s',value=>{
    expect(restrictedContent([row],value)).toBe(true);
  });
  it('preserva oferta não relacionada',()=>expect(restrictedContent([row],'Samá Garden')).toBe(false));
  it('recusa falha de consulta',async()=>expect(await containsInformative('conta',row)).toBe(true));
});
