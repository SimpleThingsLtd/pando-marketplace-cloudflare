import { themeTokens } from "../../apps/api/src/ui/styles.ts";

export const setupCss = `${themeTokens}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;color:var(--ink);background:var(--wash);font:400 15px/1.5 var(--font);-webkit-font-smoothing:antialiased}
a{color:inherit;text-underline-offset:3px}
button,input,textarea{font:inherit}
:focus-visible{outline:2px solid var(--ink);outline-offset:3px}
.frame{width:min(100% - var(--s6), 680px);margin:clamp(var(--s4),7vh,80px) auto;background:var(--paper);border:1px solid var(--line);border-radius:var(--r4);overflow-wrap:anywhere}
.top,.foot{display:flex;align-items:center;justify-content:space-between;gap:var(--s4);padding:var(--s4) var(--s6)}
.top{border-bottom:1px solid var(--line)}
.brand{font-size:var(--t-lg);font-weight:700;letter-spacing:-.015em}
.top-status{margin-left:auto;color:var(--soft);font-size:var(--t-sm);white-space:nowrap}
.top-status[data-live]{color:var(--accent-strong)}
.top-status[data-live]::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:var(--s2);vertical-align:1px}
.theme-toggle[data-waiting]{visibility:hidden}
.theme-toggle{flex:none;min-height:32px;padding:var(--s1) var(--s2);color:var(--soft);background:var(--paper);border:1px solid var(--line);border-radius:var(--r2);font-size:var(--t-xs);cursor:pointer}
.step{padding:var(--s6)}
h1,p,dl,dd,ul{margin:0}
h1{font-size:var(--t-2xl);line-height:1.15;letter-spacing:-.03em}
h1:focus{outline:none}
p,.note{color:var(--soft)}
.step>p,.block{margin-top:var(--s4)}
label,summary,dt{font-weight:650}
label{display:block;margin-bottom:var(--s2);font-size:var(--t-md)}
code,textarea{font-family:var(--mono);font-size:var(--t-sm)}
.input{display:block;width:100%;padding:var(--s2) var(--s3);background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:var(--r2)}
textarea{min-height:84px;resize:vertical}
.terms code{direction:ltr;unicode-bidi:isolate}
.note{font-size:var(--t-sm)}
.notice{margin-top:var(--s3);font-size:var(--t-md);color:var(--warn)}
.terms{border-top:1px solid var(--line)}
.terms>div{display:grid;grid-template-columns:9rem minmax(0,1fr);gap:var(--s3);padding:var(--s2) 0;border-bottom:1px solid var(--line);font-size:var(--t-md)}
.collection-box{max-height:7rem;overflow:auto;overscroll-behavior:contain;border:1px solid var(--line);border-radius:var(--r2);background:var(--wash);padding:var(--s2) var(--s3)}
.value-list{padding:0;list-style:none}
.value-list li+li{margin-top:var(--s2);border-top:1px solid var(--line);padding-top:var(--s2)}
.value-list strong,.value-list code,.value-list small{display:block}
.value-list strong span,.value-list small{font-size:var(--t-xs);font-weight:400;color:var(--soft)}
.foot{border-top:1px solid var(--line)}
.btn{display:inline-flex;justify-content:center;align-items:center;min-height:44px;background:var(--ink);color:var(--paper);border:1px solid transparent;border-radius:var(--r2);padding:var(--s2) var(--s4);text-decoration:none;font-size:var(--t-md);font-weight:650;cursor:pointer}
.foot .btn{margin-left:auto}
.btn:disabled{opacity:.55;cursor:default}
.quiet{min-height:36px;border:0;background:none;color:var(--soft);text-decoration:underline;text-underline-offset:3px;padding:0;cursor:pointer}
summary{cursor:pointer;padding:var(--s2) 0}
.manual{margin:0 var(--s6) var(--s5);color:var(--soft);font-size:var(--t-sm)}
.manual ul{padding-left:var(--s4);margin-top:var(--s2)}
.manual p,.replace p{margin-top:var(--s2)}
.replace{color:var(--soft);font-size:var(--t-sm)}
.replace h2{font-size:var(--t-md);margin:var(--s3) 0 0}
.replace ol{margin:var(--s2) 0 0;padding-left:var(--s5)}
.replace li+li{margin-top:var(--s1)}
.lines{list-style:none;padding:0;border-top:1px solid var(--line);margin-top:var(--s5)}
.lines li{display:flex;align-items:baseline;gap:var(--s3);padding:var(--s3) 0;border-bottom:1px solid var(--line);font-size:var(--t-md)}
.mark{display:inline-grid;place-items:center;flex:none;width:22px;height:22px;border-radius:50%;color:var(--soft);background:var(--wash);font-size:var(--t-sm);font-weight:700}
[data-state="pass"] .mark{color:var(--accent-strong);background:var(--accent-wash)}
[data-state="fail"] .mark,[data-state="missing"] .mark{color:var(--warn);background:var(--warn-wash)}
@media (max-width:520px){
  .frame{margin:0;width:100%;min-height:100dvh;border:0;border-radius:0;padding-bottom:72px}
  .top,.foot{padding:var(--s3) var(--s4)}
  .step{padding:var(--s5) var(--s4)}
  .manual{margin-left:var(--s4);margin-right:var(--s4)}
  .foot{position:fixed;inset:auto 0 0;background:var(--paper);z-index:1;padding-bottom:max(var(--s3),env(safe-area-inset-bottom))}
  .foot .btn{flex:1}
  .terms>div{grid-template-columns:8rem minmax(0,1fr)}
  .terms>.wide{grid-template-columns:minmax(0,1fr);gap:var(--s1)}
}
`;
