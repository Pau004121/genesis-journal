const STAGES = {before:'Before entry',tp:'TP hit',after:'After close',other:'Other'};
const COPY = value => JSON.parse(JSON.stringify(value));

/** Chart markers are separate metadata. The original uploaded file stays intact. */
export function createImageEditor({save,onSaved=async()=>{}}) {
  const style=document.createElement('style');
  style.textContent=`
  .chart-editor{width:min(960px,95vw);max-height:92vh;padding:24px;background:#102219;color:#d9eee1;border:1px solid #355d44;border-radius:18px;overflow:auto;box-sizing:border-box}
  .chart-editor::backdrop{background:#000b}.chart-editor *{box-sizing:border-box}.chart-editor header,.chart-editor footer{display:flex;align-items:center;justify-content:space-between;gap:16px}.chart-editor h2{font-size:24px;margin:0}.chart-editor h3{font-size:17px;margin:18px 0 10px}.chart-editor p{font-size:14px;color:#a9c5b2;line-height:1.6}.chart-editor button{font:inherit;cursor:pointer;border:1px solid #3b6049;border-radius:9px;padding:10px 14px;background:#193727;color:#e2f3e8}.chart-editor button:disabled{opacity:.5;cursor:wait}.chart-editor [data-chart-save]{background:#92e5b9;color:#0b2718;font-weight:650}.chart-editor [data-chart-close]{font-size:22px;line-height:1;padding:7px 12px}.chart-editor label{display:block;font-size:14px;color:#b7d1c0;margin:12px 0}.chart-editor input,.chart-editor select{display:block;width:100%;font:inherit;margin-top:7px;padding:11px;background:#09170f;border:1px solid #39543f;color:#e3f2e7;border-radius:8px}.chart-editor .chart-meta-fields{display:grid;grid-template-columns:180px 1fr;gap:16px}.chart-editor .chart-canvas{position:relative;width:100%;background:#08120c;min-height:80px;margin-top:16px;border:1px solid #35533e;border-radius:10px;overflow:hidden}.chart-editor .chart-canvas img{display:block;width:100%;height:auto}.chart-editor .chart-canvas.editable img{cursor:crosshair}.chart-editor .chart-markers{position:absolute;inset:0;pointer-events:none}.chart-editor .chart-marker{position:absolute;transform:translate(-50%,-50%);width:28px;height:28px;padding:0;border:2px solid #fff;background:#087747;color:white;border-radius:50%;font-weight:700;display:grid;place-items:center;font-size:13px;line-height:1;pointer-events:auto}.chart-editor .chart-marker.preview{background:#dccb74;color:#17291c;pointer-events:none}.chart-editor .chart-point-fields{display:grid;grid-template-columns:90px 90px 1fr;gap:12px}.chart-editor .chart-point-actions{display:flex;gap:8px;flex-wrap:wrap}.chart-editor ol{list-style:none;padding:0;margin:12px 0 20px}.chart-editor li{padding:12px 0;border-bottom:1px solid #2b4935;display:flex;align-items:center;gap:12px}.chart-editor .chart-point-number{border-radius:50%;min-width:25px;height:25px;display:grid;place-items:center;background:#28613f;font-size:13px}.chart-editor .chart-point-copy{flex:1;min-width:0;overflow-wrap:anywhere;font-size:15px}.chart-editor .chart-point-copy small{display:block;color:#87a791;margin-top:4px;font-size:12px}.chart-editor li button{font-size:13px;padding:6px 9px}.chart-editor .chart-image-summary{margin-bottom:0;overflow-wrap:anywhere}.chart-editor .chart-error{color:#ffaaa3;font-size:14px}.chart-editor .chart-status{font-size:14px;color:#9ae9b7}.chart-editor [hidden]{display:none!important}.chart-editor footer{border-top:1px solid #34523e;padding-top:18px;margin-top:18px}.chart-editor .chart-privacy{margin-bottom:0;font-size:13px}.chart-editor .chart-annotation-empty{padding:12px 0}.chart-editor fieldset{padding:0;border:0;margin:0}.chart-editor :focus-visible{outline:2px solid #a8efc1;outline-offset:3px}
  @media(max-width:600px){.chart-editor{padding:18px}.chart-editor .chart-meta-fields{grid-template-columns:1fr;gap:0}.chart-editor .chart-point-fields{grid-template-columns:1fr 1fr;gap:0 12px}.chart-editor .chart-point-label{grid-column:1/-1}.chart-editor li{flex-wrap:wrap}.chart-editor .chart-point-copy{flex-basis:70%}}
  `;
  document.head.append(style);
  const dialog=document.createElement('dialog');
  dialog.className='chart-editor';dialog.setAttribute('aria-label','Chart screenshot');
  dialog.innerHTML=`<header><div><h2 data-chart-title>Chart screenshot</h2><p data-chart-name></p></div><button type="button" data-chart-close aria-label="Close screenshot">×</button></header>
    <p class="chart-image-summary" data-chart-summary></p>
    <form data-chart-form><fieldset data-chart-fields><div class="chart-meta-fields"><label>Screenshot stage<select name="stage"><option value="before">Before entry</option><option value="tp">TP hit</option><option value="after">After close</option><option value="other">Other</option></select></label><label>Caption<input name="caption" maxlength="240" placeholder="What does this chart show?"></label></div></fieldset>
    <div class="chart-canvas"><img alt="Trade chart screenshot"><div class="chart-markers"></div></div><p data-chart-image-error hidden class="chart-error">The screenshot could not be loaded. You can still edit its labels and markers.</p>
    <div data-chart-owner><h3 data-chart-point-title>Add a marker</h3><p>Click the chart to set a position, or enter X and Y below. Positions are measured from the top-left corner.</p><div class="chart-point-fields"><label>X (%)<input name="point_x" aria-label="Marker X percent" type="number" min="0" max="100" step="0.1" value="50"></label><label>Y (%)<input name="point_y" aria-label="Marker Y percent" type="number" min="0" max="100" step="0.1" value="50"></label><label class="chart-point-label">Marker text<input name="point_text" aria-label="Marker text" maxlength="120" placeholder="e.g. TP 1 reached"></label></div><div class="chart-point-actions"><button type="button" data-chart-add>Add marker</button><button type="button" data-chart-cancel-point hidden>Cancel marker edit</button></div></div>
    <h3 data-chart-count>Markers · 0 / 20</h3><ol data-chart-points></ol><p class="chart-error" data-chart-error role="alert" hidden></p><p class="chart-status" data-chart-status role="status"></p><p class="chart-privacy" data-chart-privacy></p><footer><button type="button" data-chart-done>Close</button><button type="submit" data-chart-save>Save screenshot</button></footer></form>`;
  document.body.append(dialog);
  const $=selector=>dialog.querySelector(selector),form=$('[data-chart-form]'),field=name=>form.elements.namedItem(name);
  let context=null,points=[],baseline='',editing=-1,busy=false,hasPreview=false,previousFocus=null;
  const snapshot=()=>JSON.stringify({stage:field('stage').value,caption:field('caption').value.trim(),annotations:points});
  const isDirty=()=>dialog.open&&!!context&&!context.readOnly&&
    (snapshot()!==baseline||field('point_text').value.trim()!==''||hasPreview||editing>=0);
  function error(message=''){ $('[data-chart-error]').textContent=message;$('[data-chart-error]').hidden=!message; }
  function resetPoint(){editing=-1;hasPreview=false;field('point_text').value='';field('point_x').value='50';field('point_y').value='50';$('[data-chart-add]').textContent='Add marker';$('[data-chart-point-title]').textContent='Add a marker';$('[data-chart-cancel-point]').hidden=true;}
  function setPoint(index){if(context.readOnly||busy)return;editing=index;const point=points[index];if(!point)return;field('point_x').value=String(Math.round(point.x*1000)/10);field('point_y').value=String(Math.round(point.y*1000)/10);field('point_text').value=point.text;hasPreview=false;$('[data-chart-add]').textContent='Update marker';$('[data-chart-point-title]').textContent='Edit marker '+(index+1);$('[data-chart-cancel-point]').hidden=false;field('point_text').focus();render();}
  function render(){
    const markers=$('.chart-markers'),list=$('[data-chart-points]');markers.replaceChildren();list.replaceChildren();
    for(let index=0;index<points.length;index++){
      const point=points[index],marker=document.createElement(context.readOnly?'span':'button');marker.className='chart-marker';marker.style.left=(point.x*100)+'%';marker.style.top=(point.y*100)+'%';marker.textContent=String(index+1);marker.title=point.text;marker.setAttribute('aria-label','Marker '+(index+1)+': '+point.text);
      if(!context.readOnly){marker.type='button';marker.disabled=busy;marker.addEventListener('click',()=>setPoint(index));}markers.append(marker);
      const row=document.createElement('li'),number=document.createElement('span'),copy=document.createElement('span'),position=document.createElement('small');number.className='chart-point-number';number.textContent=String(index+1);copy.className='chart-point-copy';copy.textContent=point.text;position.textContent=`X ${Math.round(point.x*1000)/10}% · Y ${Math.round(point.y*1000)/10}%`;copy.append(position);row.append(number,copy);
      if(!context.readOnly){for(const[action,label]of[['edit','Edit'],['remove','Remove']]){const button=document.createElement('button');button.type='button';button.textContent=label;button.disabled=busy;button.setAttribute('aria-label',`${label} marker ${index+1}`);button.addEventListener('click',()=>{if(action==='edit')setPoint(index);else{points.splice(index,1);resetPoint();render();}});row.append(button);}}list.append(row);
    }
    if(!points.length){const empty=document.createElement('li');empty.className='chart-annotation-empty';empty.textContent='No markers recorded.';list.append(empty);}
    if(hasPreview&&!context.readOnly){const preview=document.createElement('span');preview.className='chart-marker preview';preview.textContent='+';preview.style.left=field('point_x').value+'%';preview.style.top=field('point_y').value+'%';markers.append(preview);}
    $('[data-chart-count]').textContent=context.readOnly?`Image notes · ${points.length}`:`Markers · ${points.length} / 20`;
    $('[data-chart-count]').hidden=context.readOnly&&!points.length;list.hidden=context.readOnly&&!points.length;
    $('[data-chart-add]').disabled=busy||(points.length>=20&&editing<0);
    $('[data-chart-save]').disabled=busy;$('[data-chart-save]').textContent=busy?'Saving…':'Save screenshot';$('[data-chart-fields]').disabled=busy;
    $('[data-chart-owner]').querySelectorAll('input,button').forEach(el=>el.disabled=busy||(el.hasAttribute('data-chart-add')&&points.length>=20&&editing<0));
  }
  function close({discard=false}={}){if(busy)return false;if(!discard&&isDirty()&&!window.confirm('Discard unsaved screenshot changes?'))return false;dialog.close();previousFocus?.focus();return true;}
  $('[data-chart-close]').addEventListener('click',close);$('[data-chart-done]').addEventListener('click',close);
  dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
  $('img').addEventListener('error',()=>{$('[data-chart-image-error]').hidden=false;});
  $('img').addEventListener('click',event=>{
    if(context?.readOnly||busy)return;const rect=event.currentTarget.getBoundingClientRect();if(!rect.width||!rect.height)return;
    resetPoint();field('point_x').value=String(Math.round(Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width))*1000)/10);field('point_y').value=String(Math.round(Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height))*1000)/10);hasPreview=true;field('point_text').focus();render();
  });
  for(const name of ['point_x','point_y'])field(name).addEventListener('input',()=>{hasPreview=field(name).validity.valid;render();});
  $('[data-chart-cancel-point]').addEventListener('click',()=>{resetPoint();render();});
  $('[data-chart-add]').addEventListener('click',()=>{
    error();const x=Number(field('point_x').value),y=Number(field('point_y').value),text=field('point_text').value.trim();
    if(!field('point_x').value||!field('point_y').value||!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>100||y<0||y>100){error('Enter X and Y between 0 and 100%.');return;}
    if(!text||text.length>120||/[\u0000-\u001f\u007f]/.test(text)){error('Enter marker text on one line, up to 120 characters.');field('point_text').focus();return;}
    if(editing<0&&points.length>=20){error('Each screenshot can contain up to 20 markers.');return;}
    const point={x:x/100,y:y/100,text};if(editing<0)points.push(point);else points[editing]=point;resetPoint();render();
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(busy||!context||context.readOnly)return;error();$('[data-chart-status]').textContent='';
    if(field('point_text').value.trim()){error('Add or update the marker before saving the screenshot.');return;}
    busy=true;render();let saved=false;
    try{const result=await save({profile_id:context.profileId,image_id:context.image.id,stage:field('stage').value,caption:field('caption').value.trim(),annotations:COPY(points),revision:context.revision});saved=true;baseline=snapshot();if(Number.isInteger(result.revision))context.revision=result.revision;await onSaved(result,{...context});busy=false;dialog.close();previousFocus?.focus();}
    catch(failure){error((saved?'Screenshot saved, but the journal could not refresh. ':'' )+(failure?.message||'Please try again.'));}
    finally{busy=false;render();}
  });
  return {
    open({image,profileId,revision,readOnly=false}){
      if(dialog.open&&!close())return false;previousFocus=document.activeElement;
      if(!image?.id||!/^\/api\/images\/[A-Za-z0-9-]{1,100}$/.test(image.url||''))throw new Error('This screenshot is not available.');
      context={image:COPY(image),profileId,revision,readOnly:!!readOnly};points=COPY(image.annotations||[]);busy=false;resetPoint();error();$('[data-chart-status]').textContent='';
      field('stage').value=Object.hasOwn(STAGES,image.stage)?image.stage:'other';field('caption').value=image.caption||'';baseline=snapshot();
      $('[data-chart-title]').textContent=readOnly?'Screenshot':'Edit screenshot';$('[data-chart-name]').textContent=image.name||'Trade chart';
      $('[data-chart-summary]').textContent=readOnly?(image.caption||''):STAGES[image.stage||'other']+(image.caption?' · '+image.caption:'');
      $('[data-chart-summary]').hidden=readOnly&&!image.caption;
      $('[data-chart-fields]').hidden=readOnly;$('[data-chart-owner]').hidden=readOnly;$('[data-chart-save]').hidden=readOnly;$('.chart-canvas').classList.toggle('editable',!readOnly);$('img').src=image.url;$('[data-chart-image-error]').hidden=true;$('img').onload=()=>{$('[data-chart-image-error]').hidden=true;};
      $('[data-chart-privacy]').textContent=readOnly
        ? image.is_public?'This image is visible when its account is public.':'This image is private.'
        : image.is_public?'Visible with this image when its account is public. Captions and markers share the image’s visibility.':'This screenshot, caption, and markers are private.';
      render();dialog.showModal();return true;
    },close,isOpen:()=>dialog.open,isDirty,isBusy:()=>busy
  };
}
