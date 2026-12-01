import { normalizeLowDetailImage } from '../../apps/worker/src/media.js';
export default {
  async fetch(req:Request):Promise<Response>{
    try{return new Response(await normalizeLowDetailImage(await req.text()));}
    catch(error){return Response.json({error:String(error)}, {status:422});}
  },
};
