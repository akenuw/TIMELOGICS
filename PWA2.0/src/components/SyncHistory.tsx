import { useEffect, useRef, useState } from 'react';
import { change, state } from '../offline/db';
import { syncOutboxNow } from '../offline/syncEngine';

export function SyncHistory({label}:{label:string}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [items,setItems]=useState<{id:string;time:string;status:string;error?:string}[]>([]);
  const [message,setMessage]=useState('');
  async function refresh(){
    const s=await state();
    if(!s)return;
    setItems([...s.queue.map(({event,error})=>({id:event.clientEventId,time:event.capturedAt,
      status:error?'Needs review':'Pending',error})),...s.receipts]);
  }
  useEffect(()=>{
    function update(){if(dialog.current?.open)void refresh()}
    window.addEventListener('timelogic:sync_complete',update);
    return ()=>window.removeEventListener('timelogic:sync_complete',update);
  },[]);
  async function retry(id:string){
    try{
      await change(s=>{
        const row=s.queue.find(x=>x.event.clientEventId===id);
        if(row)delete row.error;
      });
      await syncOutboxNow();
      await refresh();
    }catch{setMessage('Unable to upload. The original event remains on this station.')}
  }
  return <>
    <button type="button" className="btn secondary" onClick={()=>{void refresh();dialog.current?.showModal()}}>{label}</button>
    <dialog ref={dialog} style={{margin:'auto',maxWidth:'94vw',maxHeight:'75vh',border:0,borderRadius:16,padding:24}}>
      <form method="dialog"><button className="btn secondary" style={{float:'right'}}>Close</button></form>
      <h3>Station sync history</h3>
      <p>Pending events and the last 100 receipts. Times are shown in device time.</p>
      {message && <p role="alert">{message}</p>}
      {!items.length && <p>No offline activity on this station.</p>}
      {items.map(row=><div key={row.id} style={{borderTop:'1px solid #ddd',paddingBlock:10}}>
        <strong>{row.status}</strong> &middot; {new Date(row.time).toLocaleString()}
        <br/><small>{row.id}</small>
        {row.error && <p>{row.error} <button type="button" className="btn secondary" onClick={()=>void retry(row.id)}>Retry original event</button></p>}
      </div>)}
    </dialog>
  </>;
}
