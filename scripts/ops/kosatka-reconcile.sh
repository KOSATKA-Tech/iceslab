#!/bin/bash
# C1 positive user-reconcile: re-push active users to every ONLINE node so a
# failed addUser-fanout (surge/blip) can't strand a user missing on a node.
# Idempotent; uses the panel's own applyInboundsForNode. Cron: */15.
docker exec -w /app/apps/panel-backend iceslab-prod-backend node --input-type=module -e "
import('/app/apps/panel-backend/dist/prisma.js').then(async (p)=>{
  const prisma=p.prisma;
  const nodes=await prisma.node.findMany({where:{status:'online',deletedAt:null},select:{id:true,name:true}});
  const m=await import('/app/apps/panel-backend/dist/modules/inbounds/inbounds.queue.js');
  let ok=0; for(const n of nodes){ try{ await m.applyInboundsForNode(n.id); ok++; }catch(e){} }
  console.log('[reconcile] '+ok+'/'+nodes.length+' online nodes re-pushed');
  process.exit(0);
}).catch(e=>{console.error('[reconcile] ERR',e&&e.message);process.exit(1)});
"
