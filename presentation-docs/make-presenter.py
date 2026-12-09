"""Wrap a print-stack deck HTML into a standalone presenter: same animation as the dashboard viewer.
Usage: make-presenter.py in.html [out.html]   (default out: animated/<in name>)
Input is never modified. Print/PDF still works (all rules are screen-only)."""
import sys, pathlib, re
CSS = """<style id="presenter-css">@media screen{
html.pres,html.pres body{margin:0;width:100vw;height:100vh;overflow:hidden;background:#fff}
html.pres .slide{position:absolute!important;left:50%;top:50%;margin:0!important;visibility:hidden;transform-origin:center}
html.pres .slide.on{visibility:visible;animation:dk-fade .4s both}
html.pres .slide.on .a{animation:dk-in .65s cubic-bezier(.2,.7,.2,1) both;animation-delay:calc(var(--i,0)*85ms + 120ms)}
@keyframes dk-fade{from{opacity:0}to{opacity:1}}
@keyframes dk-in{from{opacity:0;translate:0 26px}to{opacity:1;translate:0 0}}
html.pres .page-num{display:none}
html.pres #pc{position:fixed;right:14px;bottom:12px;font:600 13px -apple-system,sans-serif;color:#fff;background:rgba(15,16,32,.55);padding:3px 10px;border-radius:12px;z-index:9;user-select:none}
html.pres #pb{position:fixed;left:0;bottom:0;height:3px;background:#7887dd;width:0;transition:width .3s;z-index:9}
@media (prefers-reduced-motion:reduce){html.pres .slide.on,html.pres .slide.on .a{animation:none!important}}}</style>"""
JS = """<div id="pc"></div><div id="pb"></div><script>(()=>{
const S=[...document.querySelectorAll('.slide')].filter(x=>!x.parentElement.closest('.slide'));
if(!S.length)return;document.documentElement.classList.add('pres');
const units=s=>{let n=s;while(n.children.length===1&&!/^(img|svg|table)$/i.test(n.firstElementChild.tagName))n=n.firstElementChild;
return[...n.children].flatMap(c=>c.children.length>=3&&/grid|flex/.test(getComputedStyle(c).display)?[...c.children]:[c])};
S.forEach(s=>units(s).forEach((u,i)=>{u.classList.add('a');u.style.setProperty('--i',i)}));
const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;let cur=0,tok=0;
const fit=()=>{const k=Math.min(innerWidth/1280,innerHeight/720);S.forEach(s=>s.style.transform=`translate(-50%,-50%) scale(${k})`)};
const countUp=(sl,t)=>{if(reduce)return;sl.querySelectorAll('*').forEach(el=>{if(el.children.length)return;
if(el.dataset.cu===undefined)el.dataset.cu=el.textContent.trim();const m=/^([−+-]?)(\\d[\\d,]*)(\\.\\d+)?(\\s?[%×xKMB]?)$/.exec(el.dataset.cu);
if(!m||parseFloat(getComputedStyle(el).fontSize)<36)return;
const end=parseFloat(m[2].replace(/,/g,'')+(m[3]||''));const dec=m[3]?m[3].length-1:0;
const fmt=v=>{const x=v.toFixed(dec);return m[2].includes(',')?Number(x).toLocaleString('en-US',{minimumFractionDigits:dec,maximumFractionDigits:dec}):x};
const t0=performance.now()+250;const tick=now=>{if(tok!==t){el.textContent=m[0];return}const p=Math.min(Math.max((now-t0)/1000,0),1);
el.textContent=p>=1?m[0]:m[1]+fmt(end*(1-(1-p)**3))+m[4];if(p<1)requestAnimationFrame(tick)};requestAnimationFrame(tick)})};
const go=n=>{cur=Math.max(0,Math.min(n,S.length-1));S.forEach((s,i)=>s.classList.toggle('on',i===cur));
document.getElementById('pc').textContent=(cur+1)+' / '+S.length;document.getElementById('pb').style.width=(cur+1)/S.length*100+'%';
history.replaceState(null,'','#'+(cur+1));countUp(S[cur],++tok)};
addEventListener('resize',fit);
addEventListener('keydown',e=>{const k=e.key;
if(['ArrowRight','ArrowDown','PageDown',' ','Enter'].includes(k)){e.preventDefault();go(cur+1)}
else if(['ArrowLeft','ArrowUp','PageUp','Backspace'].includes(k)){e.preventDefault();go(cur-1)}
else if(k==='Home')go(0);else if(k==='End')go(S.length-1);
else if(k==='f'||k==='F'){document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen()}});
addEventListener('click',e=>go(e.clientX<innerWidth/3?cur-1:cur+1));
let x0=null;addEventListener('touchstart',e=>x0=e.touches[0].clientX);
addEventListener('touchend',e=>{if(x0===null)return;const d=e.changedTouches[0].clientX-x0;if(Math.abs(d)>40)go(cur+(d<0?1:-1));x0=null});
fit();go((parseInt(location.hash.slice(1))||1)-1)})()</script>"""
src = pathlib.Path(sys.argv[1]); out = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else src.parent / 'animated' / src.name)
h = src.read_text()
assert h.count('</head>') == 1 and h.count('</body>') == 1, 'unexpected structure'
h = h.replace('</head>', CSS + '</head>').replace('</body>', JS + '</body>')
out.parent.mkdir(exist_ok=True); out.write_text(h); print(out, len(h))
