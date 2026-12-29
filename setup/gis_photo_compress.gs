// Pure V8 bounded JPEG still compression. No external network, Drive, or device state.
var GisPhotoCodec = (function(){
  const TARGET=100*1024, MAX_INPUT=10*1024*1024, MAX_PIXELS=16000000;
  const sizes={1:1,2:1,3:2,4:4,5:8,6:1,7:1,8:2,9:4,10:8,11:4,12:8,13:4};
  const check=(ok,message)=>{if(!ok)throw Error(message);};
  const same=(a,b)=>a.length===b.length&&a.every((n,i)=>n===b[i]);
  const ascii=(a)=>{let s='';for(let i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return s;};
  // Inspect a primary JPEG frame rather than searching for FFD9 inside EXIF/entropy.
  function primaryEnd(b,start=0){
    check(b.length>=start+4&&b[start]===255&&b[start+1]===216,'JPEG SOI missing');
    let p=start+2,scan=false,seenScan=false;
    while(p<b.length){
      let marker;
      if(scan){
        while(p<b.length&&b[p]!==255)p++;
        check(p<b.length,'JPEG EOI missing');
        while(p<b.length&&b[p]===255)p++;
        check(p<b.length,'JPEG EOI missing');
        marker=b[p++];
        if(marker===0||(marker>=208&&marker<=215))continue;
        scan=false;
      }else{
        check(b[p++]===255,'bad JPEG marker');
        while(p<b.length&&b[p]===255)p++;
        check(p<b.length,'bad JPEG marker');
        marker=b[p++];
      }
      if(marker===217){check(seenScan,'JPEG scan missing');return p;}
      check(marker!==0&&marker!==216&&!(marker>=208&&marker<=215),'bad JPEG scan marker');
      if(marker===1)continue;
      check(p+2<=b.length,'bad JPEG segment length');
      const n=b[p]*256+b[p+1];
      check(n>=2&&p+n<=b.length,'bad JPEG segment length');
      p+=n;
      if(marker===218){scan=true;seenScan=true;}
    }
    throw Error('JPEG EOI missing');
  }
  // Android Ultra HDR v1.1 has one conventional SDR JPEG and one adjacent
  // gain-map JPEG identified by both GContainer XMP and MPF. Never infer HDR
  // solely from a second image, which might instead be a burst/depth/MPO image.
  function hdrHeader(b,start,end){
    let p=start+2,xmp=[],mpf=[],dim=null,exif=false;
    while(p+4<=end){
      check(b[p++]===255,'JPEG header marker missing');
      while(p<end&&b[p]===255)p++;
      const marker=b[p++];
      if(marker===218)break;
      if(marker===1)continue;
      check(p+2<=end,'JPEG header truncated');
      const n=b[p]*256+b[p+1],from=p+2,to=p+n;
      check(n>=2&&to<=end,'JPEG header segment length');
      const body=b.subarray(from,to);
      if(marker===225&&ascii(body.subarray(0,29))==='http://ns.adobe.com/xap/1.0/\0'){
        xmp.push(ascii(body.subarray(29)));
      }else if(marker===225&&ascii(body.subarray(0,6))==='Exif\0\0')exif=true;
      else if(marker===226&&ascii(body.subarray(0,4))==='MPF\0')mpf.push({tiff:from+4,end:to});
      if([192,193,194].includes(marker)){
        check(body.length>=6&&!dim,'invalid HDR JPEG dimensions');
        dim={width:body[3]*256+body[4],height:body[1]*256+body[2]};
      }
      p=to;
    }
    check(dim&&dim.width>0&&dim.height>0,'JPEG dimensions missing');
    return {xmp:xmp.join('\n'),mpf,dim,exif};
  }
  function checkMpf(b,index,primaryEnd,secondaryEnd){
    const start=index.tiff,end=index.end,v=new DataView(b.buffer,b.byteOffset,b.byteLength);
    check(end-start>=12,'HDR MPF TIFF truncated');
    const le=v.getUint16(start)===0x4949;
    check((le||v.getUint16(start)===0x4d4d)&&v.getUint16(start+2,le)===42,'invalid HDR MPF byte order');
    const bounds=(p,n)=>check(Number.isInteger(p)&&p>=start&&n>=0&&p+n<=end,'invalid HDR MPF index offset');
    const u16=p=>{bounds(p,2);return v.getUint16(p,le);},u32=p=>{bounds(p,4);return v.getUint32(p,le);};
    const ifd=start+u32(start+4),n=u16(ifd);
    check(n<=32,'invalid HDR MPF field count');bounds(ifd+2,n*12+4);
    let entries=null,imageCount=0;
    for(let i=0;i<n;i++){
      const p=ifd+2+i*12,id=u16(p),type=u16(p+2),count=u32(p+4),value=u32(p+8);
      if(id===0xb001){check(type===4&&count===1&&!imageCount,'invalid HDR MPF image count');imageCount=value;}
      if(id===0xb002){check(type===7&&count===32&&entries===null,'invalid HDR MPF entries');entries=start+value;bounds(entries,32);}
    }
    if(secondaryEnd===undefined){check(imageCount===0&&entries===null,'gainmap MPF contains unexpected index');return;}
    check(imageCount===2&&entries!==null,'HDR MPF must contain exactly two images');
    const t0=u32(entries)&0x00ffffff,t1=u32(entries+16)&0x00ffffff;
    check((t0===0||t0===0x030000)&&t1===0,'MPF contains non-gainmap image type');
    check(u32(entries+4)===primaryEnd&&u32(entries+8)===0&&u32(entries+20)===secondaryEnd-primaryEnd&&start+u32(entries+24)===primaryEnd,'MPF lengths or offsets do not match adjacent JPEGs');
  }
  function staticHdr(b,firstEnd){
    const secondEnd=primaryEnd(b,firstEnd);
    check(secondEnd-firstEnd<=2*1024*1024,'HDR gainmap exceeds bound');
    const a=hdrHeader(b,0,firstEnd),z=hdrHeader(b,firstEnd,secondEnd);
    const x=a.xmp,y=z.xmp,unsafe=/(?:MotionPhoto|MicroVideo|GDepth|DepthMap|SoundShot|VideoFile|AudioFile|image\/mpo)/i;
    check(x&&y&&!unsafe.test(x)&&!unsafe.test(y),'unsupported multipicture or motion JPEG');
    const version=/hdrgm:Version\s*=\s*["']1\.0["']/;
    const hdrNs='http://ns.adobe.com/hdr-gain-map/1.0/';
    check(x.includes(hdrNs)&&y.includes(hdrNs)&&version.test(x)&&version.test(y)&&
      x.includes('http://ns.google.com/photos/1.0/container/')&&x.includes('http://ns.google.com/photos/1.0/container/item/')&&/<Container:Directory(?:\s|>)/.test(x),'HDR XMP identity missing');
    for(const packet of [x,y]){
      const values=[...packet.matchAll(/hdrgm:BaseRenditionIsHDR\s*=\s*["']([^"']*)["']/gi)].map(m=>m[1].trim().toLowerCase());
      if(/hdrgm:BaseRenditionIsHDR/i.test(packet))check(values.length===1&&(values[0]==='false'||values[0]==='0'),'HDR base is not verified SDR');
    }
    const semantics=[...x.matchAll(/Item:Semantic\s*=\s*["']([^"']+)["']/g)].map(m=>m[1]);
    const mimes=[...x.matchAll(/Item:Mime\s*=\s*["']([^"']+)["']/g)].map(m=>m[1]);
    const items=[...x.matchAll(/<Container:Item\b[^>]*>/g)].map(m=>m[0]);
    check(semantics.length===2&&semantics[0]==='Primary'&&semantics[1]==='GainMap'&&mimes.length===2&&mimes.every(m=>m==='image/jpeg')&&items.length===2,'unexpected HDR container items');
    const gain=items.find(s=>/Item:Semantic\s*=\s*["']GainMap["']/.test(s));
    const length=gain&&gain.match(/Item:Length\s*=\s*["'](\d+)["']/);
    check(length&&Number(length[1])===secondEnd-firstEnd,'HDR gainmap length mismatch');
    check(a.mpf.length===1&&z.mpf.length<=1&&!z.exif&&
      Math.abs(a.dim.width/a.dim.height-z.dim.width/z.dim.height)<0.02&&z.dim.width<=a.dim.width&&z.dim.height<=a.dim.height,'not a single compatible HDR gainmap');
    checkMpf(b,a.mpf[0],firstEnd,secondEnd);
    if(z.mpf.length)checkMpf(b,z.mpf[0]);
    return secondEnd;
  }
  const staticSefTags=new Map([[0x0a01,'Image_UTC_Data'],[0x0aa1,'MCC_Data'],[0x0cc1,'Color_Display_P3'],[0x0cd2,'Photo_HDR_Info'],[0x0c61,'Camera_Capture_Mode_Info'],[0x0d21,'Camera_Scene_Info'],[0x0ce1,'Gallery_DC_Data']]);
  function staticFrame(b){
    const end=primaryEnd(b);
    let bodyEnd=end,hdr=false;
    if(b[bodyEnd]===255&&b[bodyEnd+1]===216){bodyEnd=staticHdr(b,end);hdr=true;}
    if(bodyEnd===b.length)return {end,trailer:new Uint8Array(),hdr};
    // The SEF directory uses offsets relative to SEFH. Retain only known static
    // tags; no pointer records, embedded media, holes or unknown data permitted.
    const tail=b.subarray(bodyEnd),n=tail.length;
    check(n>=32&&n<=4096&&ascii(tail.subarray(n-4))==='SEFT','unsupported JPEG trailer');
    const v=new DataView(tail.buffer,tail.byteOffset,tail.byteLength);
    const dirLen=v.getUint32(n-8,true);
    const dir=n-8-dirLen;
    check(dir>=8&&dirLen>=24&&dirLen<=96&&ascii(tail.subarray(dir,dir+4))==='SEFH','invalid SEF directory');
    const version=v.getUint32(dir+4,true),count=v.getUint32(dir+8,true);
    check(version>=101&&version<=107&&count>=1&&count<=7&&dirLen===12+12*count,'unsupported SEF version/count');
    const intervals=[],types=new Set();
    for(let i=0;i<count;i++){
      const d=dir+12+i*12,type=v.getUint16(d+2,true),prefix=v.getUint16(d,true),offset=v.getUint32(d+4,true),size=v.getUint32(d+8,true);
      const start=dir-offset,finish=start+size;
      check(prefix===0&&staticSefTags.has(type)&&!types.has(type)&&start>=0&&size>=10&&size<=256&&finish<=dir&&
        v.getUint32(start,true)===v.getUint32(d,true),'invalid or non-static SEF block');
      types.add(type);
      const namesize=v.getUint32(start+4,true);
      check(namesize>=1&&namesize<=64&&namesize+8<size&&ascii(tail.subarray(start+8,start+8+namesize))===staticSefTags.get(type),'unrecognized SEF tag');
      const data=tail.subarray(start+8+namesize,finish);
      check(data.length<=128&&!/MotionPhoto|SoundShot|ftyp|mdat|moov|mpv2|QDIO|SEFH|SEFT/i.test(ascii(data)),'unsupported SEF media data');
      // Only known still-image properties. Timestamp/country code are decimal data.
      // Some newer devices store short binary numeric flags for the other names.
      if(type===0x0a01||type===0x0aa1||type===0x0d21)check(/^\d+\0?$/.test(ascii(data)),'invalid SEF time or country value');
      if(type===0x0ce1)check(/^\d+(?:,\d+){9};\d+(?:\.\d+)?;\d+(?:\.\d+)?$/.test(ascii(data)),'invalid Gallery DC data');
      intervals.push([start,finish]);
    }
    intervals.sort((a,b)=>a[0]-b[0]);let p=0;
    for(const [a,b] of intervals){check(a===p,'SEF data overlap or gap');p=b;}
    check(p===dir,'SEF trailing unreferenced data');
    return {end,trailer:tail,hdr};
  }
  function staticTrailer(input){
    check(input.length>=4&&input.length<=16*1024*1024,'JPEG source size limit');
    return staticFrame(new Uint8Array(input)).trailer.slice();
  }
  function isStaticSource(input){staticTrailer(input);return true;}
  function jpeg(bytes){
    const frame=staticFrame(bytes);
    bytes=bytes.subarray(0,frame.end);
    let p=2,exif=null,dim=null,icc=[];
    while(p+4<=bytes.length){
      check(bytes[p++]===255,'bad JPEG marker');
      while(p<bytes.length&&bytes[p]===255)p++;
      const marker=bytes[p++];
      if(marker===218)break;
      check(marker!==217,'missing scan');
      if(marker===1||(marker>=208&&marker<=215))continue;
      const n=bytes[p]*256+bytes[p+1],start=p+2,end=p+n;
      check(n>=2&&end<=bytes.length,'bad JPEG segment length');
      const body=bytes.subarray(start,end);
      if(marker===225&&ascii(body.subarray(0,6))==='Exif\0\0'){
        check(!exif,'ambiguous duplicate EXIF');
        exif=bytes.slice(start-4,end);
      }else if(marker===225&&/xap\/1\.0\/|xmp\/extension\//.test(ascii(body.subarray(0,40)))){
        // The still EXIF is authoritative. Do not silently discard independent capture
        // metadata from XMP, including extended packets.
        check(!/GPSLatitude|GPSLongitude|GPSAltitude|GPSDateStamp|GPSTimeStamp|DateTimeOriginal|CreateDate|OffsetTimeOriginal|DateTimeDigitized|xmp\/extension\//i.test(ascii(body)),'independent XMP capture metadata requires another verified method');
      }else if(marker===226&&ascii(body.subarray(0,12))==='ICC_PROFILE\0')icc.push(bytes.slice(start-4,end));
      if([192,193,194].includes(marker)){
        check(!dim&&body.length>=6&&body[0]===8&&(body[5]===1||body[5]===3),'unsupported JPEG pixels');
        const w=body[3]*256+body[4],h=body[1]*256+body[2];
        check(w>0&&h>0&&w*h<=MAX_PIXELS,'image resolution exceeds server limit');
        dim={width:w,height:h};
      }
      p=end;
    }
    check(dim,'JPEG dimensions missing');
    return {exif,dim,icc,frame};
  }
  function tiff(exif){
    const bytes=exif, v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),base=10;
    check(bytes.length>=18,'bad EXIF');
    const le=v.getUint16(base)===0x4949;
    check((le||v.getUint16(base)===0x4d4d)&&v.getUint16(base+2,le)===42,'bad TIFF byte order');
    const bounds=(offset,n)=>check(Number.isInteger(offset)&&Number.isInteger(n)&&offset>=8&&n>=0&&offset+n<=bytes.length-base,'bad TIFF offset');
    const u16=(offset)=>{bounds(offset,2);return v.getUint16(base+offset,le);};
    const u32=(offset)=>{bounds(offset,4);return v.getUint32(base+offset,le);};
    const seen=new Set(),reachable=[],primaryEntries=[],primaryIfds=[];
    function ifd(off,main){
      check(!seen.has(off),'duplicate TIFF IFD');
      seen.add(off);check(seen.size<=16,'too many TIFF IFDs');
      const count=u16(off);
      check(count<=1024,'large TIFF IFD');bounds(off,2+12*count+4);
      if(main)reachable.push([off,off+2+12*count+4]);
      const tags=new Map();
      for(let i=0;i<count;i++){
        const o=off+2+i*12,tag=u16(o),type=u16(o+2),num=u32(o+4),size=sizes[type];
        check(size&&num>0&&num<=65535,'unsupported TIFF field');
        const len=num*size,ptr=len<=4?o+8:u32(o+8);bounds(ptr,len);
        check(!tags.has(tag),'duplicate TIFF tag');
        const entry={tag,type,num,len,ptr,o};tags.set(tag,entry);
        if(main){reachable.push([ptr,ptr+len]);primaryEntries.push(entry);}
        // Known pointer chains in primary IFDs.
        if(main&&[0x8769,0x8825,0xa005,0x014a].includes(tag)){
          check((type===4||type===13)&&num<=8,'unsupported TIFF pointer');
          entry.children=[];
          for(let j=0;j<num;j++)entry.children.push(ifd(u32(ptr+j*4),true));
        }
        // Unknown additional IFD pointer types are unsafe to trim.
        if(main&&type===13&&![0x8769,0x8825,0xa005,0x014a].includes(tag))entry.unknownPointer=true;
      }
      const result={tags,off,nextPtr:off+2+12*count,next:u32(off+2+12*count)};if(main)primaryIfds.push(result);return result;
    }
    // Header offsets 0..7 don't go through bounds() above.
    const root=ifd(v.getUint32(base+4,le),true);
    function child(tag){const c=root.tags.get(tag);return c?.children?.[0]||null;}
    const capture=child(0x8769),gps=child(0x8825);
    check(capture&&gps,'EXIF capture or GPS missing');
    const raw=e=>e?bytes.slice(base+e.ptr,base+e.ptr+e.len):new Uint8Array();
    const str=e=>e&&e.type===2?ascii(raw(e)).split('\0')[0]:'';
    const number=e=>{check(e&&e.num===1&&(e.type===3||e.type===4),'bad TIFF numeric field');return e.type===3?u16(e.ptr):u32(e.ptr);};
    const rational=(e,i)=>{check(e&&e.type===5&&e.num>i,'bad GPS rational');const a=u32(e.ptr+i*8),b=u32(e.ptr+i*8+4);check(b>0,'redacted or invalid GPS denominator');return a/b;};
    const coord=(field,ref,range)=>{
      const e=gps.tags.get(field),r=str(gps.tags.get(ref));
      check(e&&e.num===3&&(range===90?/^[NS]$/:/^[EW]$/).test(r),'redacted or invalid GPS direction');
      const d=rational(e,0),m=rational(e,1),s=rational(e,2),value=d+m/60+s/3600;
      check(m<60&&s<60&&value<=range,'bad GPS position');
      return value*(/[SW]/.test(r)?-1:1);
    };
    const lat=coord(2,1,90),lon=coord(4,3,180);check(lat!==0||lon!==0,'zero placeholder GPS');
    const date=str(capture.tags.get(0x9003));
    check(/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(date),'capture timestamp missing');
    const orientation=root.tags.has(0x0112)?number(root.tags.get(0x0112)):1;
    check(orientation>=1&&orientation<=8,'bad EXIF orientation');
    const compareTags=(ifd)=>[...ifd.tags.values()].filter(e=>![0xa002,0xa003].includes(e.tag)).map(e=>[e.tag,e.type,e.num,Array.from(raw(e))]);
    const captureSignature=JSON.stringify({gps:compareTags(gps),dates:[0x9003,0x9004,0x9010,0x9011,0x9012,0x9290,0x9291,0x9292].map(tag=>Array.from(raw(capture.tags.get(tag)))),date0:Array.from(raw(root.tags.get(0x0132))),orientation});
    const thumbnail=root.next?ifd(root.next,false):null;
    function geometry(w,h){
      let trim=bytes.length-base;
      if(root.next){
        // Trim exclusively a complete trailing EXIF JPEG thumbnail whose interval
        // is after IFD1 and all primary-reachable values. Otherwise retain all bytes.
        const offset=thumbnail.tags.get(0x0201),length=thumbnail.tags.get(0x0202);
        if(offset&&length){
          const pos=number(offset),len=number(length);bounds(pos,len);
          const thumbValues=[...thumbnail.tags.values()].every(e=>e.ptr+e.len<=pos);
          const primaryValues=reachable.every(([a,b])=>b<=pos);
          const unknown=primaryIfds.some(d=>d!==root&&d.next)||primaryEntries.some(e=>e.unknownPointer||
            // Alternate image data or strip offsets could reference bytes unknown to TIFF field parser.
            [0x0111,0x0144,0x0201,0x0202].includes(e.tag));
          if(!thumbnail.next&&!unknown&&thumbValues&&primaryValues&&thumbnail.nextPtr+4<=pos&&
              len>=4&&pos+len===trim&&bytes[base+pos]===255&&bytes[base+pos+1]===216&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217){
            trim=pos;
          }
        }
      }
      const result=bytes.slice(0,base+trim);
      const b=new DataView(result.buffer,result.byteOffset,result.byteLength);
      function set(e,value){if(!e)return;number(e);if(e.type===3)b.setUint16(base+e.ptr,value,le);else b.setUint32(base+e.ptr,value,le);}
      set(root.tags.get(0x0100),w);set(root.tags.get(0x0101),h);
      set(capture.tags.get(0xa002),w);set(capture.tags.get(0xa003),h);
      // Pixels remain in their original storage orientation. Preserve Orientation itself.
      b.setUint32(base+root.nextPtr,0,le);
      b.setUint16(2,result.length-2,false);
      return result;
    }
    function preview(){
      // Accept only an actual bounded IFD1 JPEG in the original; do not invent pixels.
      if(!thumbnail||![1,6,8].includes(orientation))return null;
      const offset=thumbnail.tags.get(0x0201),length=thumbnail.tags.get(0x0202);
      if(!offset||!length)return null;
      const pos=number(offset),len=number(length);bounds(pos,len);
      if(len<4||len>TARGET||pos+len!==bytes.length-base)return null;
      if(thumbnail.tags.has(0x0112)&&number(thumbnail.tags.get(0x0112))!==orientation)return null;
      const b=bytes.slice(base+pos,base+pos+len);return b;
    }
    return {signature:captureSignature,geometry,preview};
  }
  function scaleDown(img,factor){
    const w=Math.max(1,Math.round(img.width*factor)),h=Math.max(1,Math.round(img.height*factor));
    const out=new Uint8Array(w*h*4);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const ax=x*img.width/w,ay=y*img.height/h,bx=(x+1)*img.width/w,by=(y+1)*img.height/h;
      const x0=Math.floor(ax),y0=Math.floor(ay),x1=Math.max(x0+1,Math.min(img.width,Math.ceil(bx))),y1=Math.max(y0+1,Math.min(img.height,Math.ceil(by)));
      let r=0,g=0,b=0,n=0;
      for(let yy=y0;yy<y1;yy++)for(let xx=x0;xx<x1;xx++){
        const i=(yy*img.width+xx)*4;r+=img.data[i];g+=img.data[i+1];b+=img.data[i+2];n++;
      }
      const o=(y*w+x)*4;out[o]=Math.round(r/n);out[o+1]=Math.round(g/n);out[o+2]=Math.round(b/n);out[o+3]=255;
    }
    return {data:out,width:w,height:h};
  }
  function pack(jpg,segments,trailer){
    const n=jpg.length+segments.reduce((t,b)=>t+b.length,0)+trailer.length;
    const result=new Uint8Array(n);result.set(jpg.subarray(0,2));
    let p=2;for(const segment of segments){result.set(segment,p);p+=segment.length;}
    result.set(jpg.subarray(2),p);result.set(trailer,p+jpg.length-2);return result;
  }
  function fastPreview(source,metadata){
    try {
      const thumb=metadata.preview();if(!thumb)return null;
      const p=jpeg(thumb);
      if(p.exif||p.frame.hdr||p.frame.trailer.length||
          Math.max(p.dim.width,p.dim.height)<512||
          p.dim.width>source.dim.width||p.dim.height>source.dim.height||
          Math.abs(p.dim.width/p.dim.height-source.dim.width/source.dim.height)>0.02)return null;
      const exif=metadata.geometry(p.dim.width,p.dim.height);
      if(p.icc.length&&(p.icc.length!==source.icc.length||!p.icc.every((x,i)=>same(x,source.icc[i]))))return null;
      const out=pack(thumb,[exif,...(p.icc.length?[]:source.icc)],source.frame.trailer);
      if(out.length>TARGET)return null;
      return out;
    }catch(_){return null;}
  }
  function compress(input){
    check(input.length>=4&&input.length<=MAX_INPUT,'input exceeds server compression size limit');
    const src=new Uint8Array(input),original=jpeg(src);
    check(original.exif,'GPS EXIF missing');
    const metadata=tiff(original.exif);
    const minimum=Math.min(700,Math.max(original.dim.width,original.dim.height));
    check(Math.max(original.dim.width,original.dim.height)>=560,'original image below minimum size');
    if(src.length<=TARGET)return src; // already verified, no recompression needed
    const quick=fastPreview(original,metadata);if(quick)return quick;
    let image=GisJpegCodec.decode(src.subarray(0,original.frame.end),{useTArray:true,formatAsRGBA:true,tolerantDecoding:false,maxResolutionInMP:16,maxMemoryUsageInMB:128,targetLong:1280});
    check(image.sourceWidth===original.dim.width&&image.sourceHeight===original.dim.height,'decoded geometry mismatch');
    for(let pass=0;pass<4;pass++){
      const segment=metadata.geometry(image.width,image.height);
      const segments=[segment,...original.icc],budget=TARGET-segments.reduce((sum,b)=>sum+b.length,0)-original.frame.trailer.length;
      check(budget>=12000,'metadata too large for useful compressed still');
      let best=null;
      // Test quality in descending order; the quality floor guards badly degraded images.
      for(const quality of [76,62,48,36]){
        const encoded=GisJpegCodec.encode(image,quality).data;
        if(encoded.length>budget)continue;
        best=pack(encoded,segments,original.frame.trailer);break;
      }
      if(best){
        const verified=jpeg(best);
        check(best.length<=TARGET&&tiff(verified.exif).signature===metadata.signature&&same(verified.exif,segment)&&same(verified.frame.trailer,original.frame.trailer)&&
          verified.dim.width===image.width&&verified.dim.height===image.height,'output capture metadata mismatch');
        return best;
      }
      const next=Math.floor(Math.max(image.width,image.height)*0.8);
      if(next<minimum)break; // do not silently accept a tiny thumbnail
      image=scaleDown(image,0.8);
    }
    throw Error('could not reach 100KiB at minimum 700px/quality 36');
  }
  function verify(originalInput,resultInput){
    check(originalInput.length<=MAX_INPUT&&resultInput.length<=TARGET,'JPEG exceeds size limit');
    const a=new Uint8Array(originalInput),b=new Uint8Array(resultInput);
    const source=jpeg(a),out=jpeg(b);
    check(source.exif&&out.exif,'EXIF required');
    const original=tiff(source.exif),result=tiff(out.exif);
    check(original.signature===result.signature&&same(source.frame.trailer,out.frame.trailer),'capture or static SEF metadata mismatch');
    if(!same(a,b)){
      check(!out.frame.hdr,'compressed output must be ordinary SDR JPEG');
      const small=Math.max(out.dim.width,out.dim.height)<Math.min(700,Math.max(source.dim.width,source.dim.height));
      if(small){const quick=fastPreview(source,original);check(quick&&same(quick,b),'small result is not the exact original camera preview');}
      check(out.dim.width<=source.dim.width&&out.dim.height<=source.dim.height,'compressed image dimensions outside acceptable bounds');
      check(Math.abs(out.dim.width/out.dim.height-source.dim.width/source.dim.height)<(small?0.02:0.01),'aspect ratio changed');
      check(same(out.exif,original.geometry(out.dim.width,out.dim.height)),'unexpected EXIF byte differences');
      check(source.icc.length===out.icc.length&&source.icc.every((x,i)=>same(x,out.icc[i])),'color profile mismatch');
    }
    const decoded=GisJpegCodec.decode(b.subarray(0,out.frame.end),{useTArray:true,formatAsRGBA:true,tolerantDecoding:false,maxResolutionInMP:16,maxMemoryUsageInMB:128,targetLong:64});
    check(decoded.sourceWidth===out.dim.width&&decoded.sourceHeight===out.dim.height,'result decode geometry mismatch');
    return true;
  }
  return {compress,verify,isStaticSource,staticTrailer,hasHdrGainMap:(input)=>staticFrame(new Uint8Array(input)).hdr};
})();
