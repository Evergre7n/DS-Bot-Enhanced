// 跟随 DS Bot 的主题、窗口宽度和侧栏布局。
export const BOARD_CSS = `
/* 侧栏在两种宽度下使用同一入口。 */
.bt-board-entry,.bt-board-related{border:0;background:transparent;color:var(--bt-ink);display:flex;align-items:center;gap:9px;cursor:pointer;font:inherit;font-size:13px;font-weight:550;padding:9px 11px;border-radius:10px;text-align:left;line-height:1.35;flex:none;flex-wrap:wrap}
.bt-board-entry{margin:0 0 5px;align-self:stretch;row-gap:5px}
.bt-board-entry:hover,.bt-board-related:hover{background:var(--bt-hover)}
.bt-board-entry[aria-pressed=true]{background:var(--bt-active)}
.bt-board-entry>svg:first-child,.bt-board-related>svg:first-child{color:var(--bt-accent)}
.bt-board-entry>strong,.bt-board-top h2 span,.bt-board-col h3 span,.bt-board-history>button span{font:inherit;line-height:18px;text-align:center;border-radius:6px;font-size:11px;font-weight:600;min-width:20px;padding:0 5px;background:var(--bt-tag-bg);color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-board-entry strong,.bt-board-related>svg:last-child{margin-left:auto}
.bt-board-entry strong[data-urgent=true]{color:var(--bt-warn)}
.bt-board-entry small{display:flex;flex:1 1 100%;padding-left:27px;font-size:11px;gap:8px;color:var(--bt-ink-2);flex-wrap:wrap}
.bt-board-entry small span{display:inline-flex;gap:3px;align-items:center}
.bt-board-entry.is-rail{margin:0 auto 6px;position:relative;padding:11px}
.bt-board-entry.is-rail strong{position:absolute;right:-4px;top:0;line-height:15px;min-width:16px;background:var(--bt-card);box-shadow:0 0 0 1px var(--bt-line);font-size:10px}
.bt-board-related{width:100%;background:var(--bt-tag-bg);padding:11px 13px}
.bt-workspace{container:task-view / inline-size;outline:none;isolation:isolate;overscroll-behavior:contain;font-size:13px;line-height:1.5;--tw-stroke:var(--bt-line-2);--tw-tint:color-mix(in srgb,var(--bt-accent) 11%,transparent);--tw-paper:color-mix(in srgb,var(--bt-card) 95%,var(--bt-main));--tw-muted:var(--bt-ink-2);--tw-good:color-mix(in srgb,var(--bt-green) 54%,var(--bt-ink));--tw-alert:var(--bt-warn);--tw-red:var(--bt-danger);--tw-pad:clamp(16px,2.7cqi,36px)}
.bt-workspace *{box-sizing:border-box;min-width:0}
.bt-workspace :is(h2,h3,h4,p,dl,dt,dd){margin:0}
.bt-workspace button,.bt-workspace input,.bt-workspace select,.bt-workspace textarea{font:inherit;color:inherit}
.bt-workspace button,.bt-workspace select,.bt-workspace summary{cursor:pointer;-webkit-app-region:no-drag}
.bt-workspace button{display:inline-flex;align-items:center;justify-content:center;gap:7px;background:transparent;border:1px solid transparent;border-radius:8px;min-height:32px;padding:5px 10px;font-weight:550;transition:color .14s,background-color .14s,border-color .14s}
.bt-workspace button:disabled{opacity:.46;cursor:default}
.bt-workspace button:not(:disabled):hover{background:var(--bt-hover)}
.bt-workspace :is(button,input,textarea,select,summary,a):focus-visible,.bt-board-entry:focus-visible,.bt-board-related:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-workspace svg{flex:none}
.bt-workspace button.bt-board-primary,.bt-workspace button.bt-board-primary:not(:disabled):hover{background:var(--bt-accent);color:var(--bt-accent-ink);padding:7px 15px}
.bt-workspace button.bt-board-primary:not(:disabled):hover{filter:brightness(1.08)}
.bt-workspace button.bt-board-icon{padding:6px;color:var(--tw-muted)}
.bt-workspace button.bt-board-link,.bt-workspace a{color:var(--bt-accent);text-align:start;overflow-wrap:anywhere;text-decoration:none;padding:0;border:0;min-height:0}
.bt-workspace button.bt-board-link:hover,.bt-workspace a:hover{text-decoration:underline;background:transparent}
.bt-workspace button.bt-board-destructive{background:var(--tw-red);color:var(--bt-im-mark-ink)}
.bt-workspace button.bt-board-destructive:not(:disabled):hover{background:var(--tw-red);filter:brightness(1.1)}
.bt-workspace button.bt-board-danger{color:var(--tw-red)}
.bt-board-page{display:flex;flex-direction:column;gap:15px;padding:24px var(--tw-pad) 0;flex:auto;min-height:0;overflow-y:auto}
.bt-board-top{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.bt-board-top h2{display:flex;align-items:center;gap:10px;font-size:23px;font-weight:650;letter-spacing:-.035em;line-height:1.3}
.bt-board-top h2 span{font-size:12px;line-height:21px;min-width:23px}
.bt-board-top .bt-board-scope{color:var(--tw-muted);font-size:12px;max-width:34%;background:var(--bt-hover);overflow:hidden;white-space:nowrap}
.bt-board-views{margin-left:auto;display:flex;border:1px solid var(--bt-line);border-radius:10px;padding:3px;background:var(--bt-sidebar)}
.bt-board-views button{width:33px;padding:5px;min-height:27px;border-radius:6px;color:var(--tw-muted)}
.bt-board-views button[aria-pressed=true]{background:var(--bt-card);color:var(--bt-ink);box-shadow:0 1px 4px var(--bt-line),0 0 0 1px var(--bt-line)}
.bt-board-query,.bt-workspace select,.bt-board-field input,.bt-board-field textarea{border:1px solid var(--tw-stroke);border-radius:8px;background:var(--bt-main);min-height:34px;line-height:1.45}
.bt-board-query{display:flex;align-items:center;gap:7px;padding:6px 11px;color:var(--tw-muted);flex:1 1 146px;max-width:310px}
.bt-board-query input{width:100%;height:20px;padding:0;background:none;border:0;color:var(--bt-ink);outline:0}
.bt-board-query input:focus-visible{outline:none}
.bt-board-query:focus-within{border-color:var(--bt-accent);box-shadow:0 0 0 2px var(--tw-tint)}
.bt-board-query input::placeholder{color:var(--tw-muted)}
.bt-board-filters,.bt-board-criteria,.bt-board-controls,.bt-board-stats{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.bt-board-filters{font-size:12.5px}
.bt-workspace select{padding:6px 24px 6px 10px;text-overflow:ellipsis;appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 51%),linear-gradient(135deg,currentColor 50%,transparent 51%);background-position:calc(100% - 12px) 52%,calc(100% - 8px) 52%;background-size:4px 4px;background-repeat:no-repeat}
.bt-board-criteria select{max-width:155px;color:var(--tw-muted)}
.bt-board-criteria select[data-value=true],.bt-board-filters button[aria-pressed=true],.bt-board-stats button[aria-pressed=true]{background-color:var(--tw-tint);color:var(--bt-accent);border-color:color-mix(in srgb,var(--bt-accent) 45%,transparent)}
.bt-workspace select option{color:var(--bt-ink);background:var(--tw-paper)}
.bt-board-filters .bt-board-filter-toggle{display:none}
.bt-board-filters button{color:var(--tw-muted);font-weight:500}
.bt-board-filters .bt-board-mine{border:1px solid var(--tw-stroke);min-height:34px}
.bt-board-stats{gap:5px;border-bottom:1px solid var(--bt-line);padding:0 0 14px}
.bt-board-stats button{font-size:12px;color:var(--tw-muted);padding:4px 10px;font-weight:450}
.bt-board-stats button b{font-size:14px;color:var(--bt-ink);font-variant-numeric:tabular-nums}
.bt-board-stats button[data-stat=overdue] span,.bt-board-entry [data-stat=overdue]{color:var(--bt-warn)}
.bt-board-alert{padding:9px 12px;border-radius:8px;background:color-mix(in srgb,var(--bt-warn) 9%,transparent);font-size:12px;color:var(--bt-warn);overflow-wrap:anywhere}
.bt-board-body{display:flex;flex:1;flex-direction:column;gap:16px;min-height:0;padding-bottom:18px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
.bt-board-lanes{flex:1 0 auto;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(206px,1fr);align-items:stretch;gap:12px;min-height:230px}
.bt-board-col{border-radius:12px;background:color-mix(in srgb,var(--bt-ink) 3.8%,var(--bt-main));padding:10px;--tw-phase:var(--bt-ink-2)}
.bt-board-col[data-status=doing]{--tw-phase:var(--bt-accent)}
.bt-board-col[data-status=blocked]{--tw-phase:var(--tw-alert)}
.bt-board-col[data-status=report],.bt-board-col[data-status=confirm]{--tw-phase:var(--bt-warn)}
.bt-board-col[data-status=review]{--tw-phase:var(--tw-good)}
.bt-board-col h3{display:flex;align-items:center;gap:8px;font-size:13px;line-height:24px;font-weight:600;padding:3px 4px 11px}
.bt-board-col h3 i{width:8px;height:8px;border-radius:50%;background:var(--tw-phase)}
.bt-board-col h3 span{margin-left:auto}
.bt-board-stack,.bt-board-history{display:flex;flex-direction:column;gap:9px}
.bt-board-earlier{display:flex;flex:none;align-items:center;gap:6px;min-height:26px;padding:3px 4px;text-align:left;font-size:12px;color:var(--tw-muted);border-radius:6px}
.bt-board-earlier b{margin-left:auto;font-variant-numeric:tabular-nums}
.bt-board-earlier:hover,.bt-board-earlier[aria-expanded=true]{background:color-mix(in srgb,var(--bt-ink) 6%,transparent)}
.bt-board-earlier[aria-expanded=true]>svg{transform:rotate(90deg)}
.bt-board-items{display:contents}
.bt-board-lanes:not(.is-compact){flex:1 0 0;grid-template-rows:minmax(0,1fr)}
.bt-board-lanes:not(.is-compact) .bt-board-col{display:flex;flex-direction:column;min-height:0}
.bt-board-lanes:not(.is-compact) .bt-board-stack{min-height:0}
.bt-board-lanes:not(.is-compact) .bt-board-items{display:flex;flex-direction:column;gap:9px;min-height:0;overflow-y:auto;scrollbar-width:thin;padding:2px;margin:-2px}
.bt-board-items>.bt-task-tile{flex-shrink:0}
.bt-board-pages{flex-shrink:0}
.bt-board-pages{display:flex;justify-content:space-between;align-items:center;gap:3px;font:inherit;font-size:11px;font-variant-numeric:tabular-nums;color:var(--tw-muted)}
.bt-board-pages button{display:grid;place-items:center;padding:5px;border-radius:6px;color:var(--bt-ink-2)}
.bt-board-pages button:first-child svg{transform:rotate(180deg)}
.bt-board-pages button:disabled{opacity:.35}
.bt-board-pages button:enabled:hover{background:color-mix(in srgb,var(--bt-ink) 8%,transparent)}
.bt-board-clear{display:grid;place-items:center;min-height:72px;color:var(--tw-muted);font-size:12px;border-radius:10px;border:1px dashed var(--tw-stroke)}
.bt-board-placeholder{flex:1;display:flex;flex-direction:column;min-height:180px;align-items:center;justify-content:center;gap:9px;text-align:center;color:var(--tw-muted);font-size:13px;padding-bottom:6vh}
.bt-board-placeholder>b{font-weight:600;color:var(--bt-ink);font-size:17px}
.bt-workspace .bt-task-tile{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:17px 10px;align-items:center;min-height:88px;width:100%;padding:14px;text-align:left;color:var(--bt-ink);background:var(--tw-paper);border:1px solid var(--bt-line);border-radius:10px;box-shadow:var(--bt-card-shadow)}
.bt-workspace .bt-task-tile:not(:disabled):hover{background:color-mix(in srgb,var(--bt-accent) 4%,var(--tw-paper));border-color:color-mix(in srgb,var(--bt-accent) 45%,var(--bt-line))}
.bt-task-title{grid-column:1/-1;display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-height:1.55;overflow-wrap:anywhere;font-size:14px;font-weight:580}
.bt-task-assignee,.bt-task-progress{display:flex;align-items:center;gap:6px;color:var(--tw-muted);font-size:12px;font-weight:450}
.bt-task-assignee>span:last-child{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.bt-task-assignee>:first-child{flex:none}
.bt-task-progress{font-variant-numeric:tabular-nums;justify-self:end;text-align:end;max-width:115px}
.bt-task-track{display:block;width:34px;height:4px;overflow:hidden;border-radius:4px;background:var(--bt-line-2)}
.bt-task-track i{display:block;height:100%;background:var(--tw-phase,var(--bt-accent));border-radius:inherit}
.bt-board-history{flex:none}
.bt-board-history>button:first-child{align-self:flex-start;color:var(--tw-muted)}
.bt-board-history>button[aria-expanded=true]>svg{transform:rotate(90deg)}
.bt-board-lanes.is-compact{display:flex;flex-direction:column;gap:14px;flex:none;min-height:0}
.is-compact .bt-board-col{padding:0;background:none}
.is-compact .bt-board-col h3{padding:4px 10px}
.is-compact .bt-board-col h3 span{margin:0}
.is-compact .bt-board-stack{gap:1px}
.bt-workspace .bt-task-tile.is-line{border:none;border-bottom:1px solid var(--bt-line);box-shadow:none;background:none;border-radius:6px;min-height:44px;grid-template-columns:1fr minmax(80px,20%) minmax(96px,16%);padding:9px 12px}
.bt-task-tile.is-line .bt-task-title{display:block;grid-column:auto;white-space:nowrap;text-overflow:ellipsis;font-size:13px}

.bt-board-shade{position:absolute;inset:0;display:flex;justify-content:flex-end;background:color-mix(in srgb,var(--bt-qr-ink) 27%,transparent);z-index:1}
.bt-board-sheet{display:flex;flex-direction:column;width:min(452px,100%);box-shadow:var(--bt-dialog-shadow);background:var(--bt-main);border-left:1px solid var(--bt-line);outline:none}
.bt-board-sheet>header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--bt-line);padding:13px 14px 13px 22px;font-size:14px}
.bt-board-sheet>header button{padding:5px;color:var(--tw-muted)}
.bt-board-scroll{overflow-y:auto;overscroll-behavior:contain;padding:20px 22px 34px;scrollbar-width:thin}
.bt-board-detail,.bt-board-form,.bt-board-meta,.bt-board-part,.bt-board-field,.bt-board-confirm{display:flex;flex-direction:column;gap:15px;overflow-wrap:anywhere}
.bt-board-detail h3,.bt-board-preview h3{font-weight:640;line-height:1.45;font-size:19px}
.bt-board-detail p,.bt-board-preview p,.bt-board-confirm p{white-space:pre-wrap;line-height:1.65}
.bt-board-detail small,.bt-board-sub,.bt-board-preview>span,.bt-board-confirm small{color:var(--tw-muted);font-size:12px;font-weight:450}
.bt-board-id,.bt-board-event small{font-variant-numeric:tabular-nums}
.bt-board-detail dl{display:flex;flex-direction:column;gap:7px;border-radius:10px;background:var(--bt-tag-bg);padding:14px}
.bt-board-kv{display:grid;grid-template-columns:minmax(80px,29%) 1fr;gap:10px;font-size:12.5px}
.bt-board-detail dt{color:var(--tw-muted)}
.bt-board-part{gap:9px;padding-top:13px;border-top:1px solid var(--bt-line)}
.bt-board-part h4{font-size:13.5px;font-weight:600}
.bt-board-part summary{color:var(--bt-accent)}
.bt-board-part .bt-board-origin{margin:10px 0;max-height:36vh;overflow:auto;padding:12px;background:var(--bt-tag-bg);border-radius:8px}
.bt-board-step{display:flex;gap:10px;align-items:flex-start}
.bt-board-step input{margin:3px 0 0;accent-color:var(--tw-good);opacity:1}
.bt-board-step small{display:block;margin-top:2px}
.bt-board-delivery,.bt-board-confirm,.bt-board-preview{background:var(--bt-tag-bg);padding:14px;border-radius:10px;display:flex;flex-direction:column;gap:10px}
.bt-board-delivery .bt-board-proof,.bt-board-outcome{font-size:12px}
.bt-board-delivery code{white-space:pre-wrap;overflow-wrap:anywhere}
.bt-board-delivery .bt-board-proof>.bt-board-link{white-space:normal;overflow-wrap:anywhere;text-align:start}
.bt-board-file{display:grid;gap:6px;margin-top:8px;line-height:1.5;word-break:break-word}
.bt-board-file code{user-select:text}
.bt-board-event{border-left:2px solid var(--bt-line-2);padding-left:12px}
.bt-board-event p{font-size:12px;color:var(--tw-muted)}
.bt-board-field{gap:6px}
.bt-board-field>span{font-weight:550;font-size:12px;color:var(--tw-muted)}
.bt-board-field :is(input,textarea,select){font-size:13px;width:100%;padding:9px 11px;resize:vertical}
.bt-board-pair{display:grid;grid-template-columns:1fr 1.65fr;gap:12px}
.bt-board-controls>button,.bt-workspace .bt-board-soft{border:1px solid var(--tw-stroke);font-size:12.5px}
.bt-workspace .bt-board-quiet{color:var(--tw-muted);align-self:flex-start;font-size:12px}
.bt-board-form>.bt-board-controls{justify-content:flex-end}
.bt-board-rating{border:1px solid var(--tw-stroke);border-radius:10px;padding:9px 11px;font-variant-numeric:tabular-nums}
.bt-board-rating summary{cursor:pointer;font-size:13px;overflow-wrap:anywhere}
.bt-board-rating summary span{font-size:12px;float:right;color:var(--tw-muted)}
.bt-board-rating summary b{font-size:14px;color:var(--bt-accent)}
.bt-rating-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:10px 0 8px}
.bt-rating-pair input{min-width:0;box-sizing:border-box}
.bt-board-rating small{display:block;line-height:1.55;overflow-wrap:anywhere}
.bt-board-rating .bt-board-link{margin-top:6px}
.bt-board-rating small[role=alert]{color:var(--bt-danger)}
.bt-board-meta button{align-self:flex-end}
@container task-view (max-width:965px){
  .bt-board-filters .bt-board-filter-toggle{display:inline-flex;border:1px solid var(--tw-stroke);height:34px}
  .bt-board-filters[data-show=false] .bt-board-criteria{display:none}
  .bt-board-criteria{order:5;width:100%}
  .bt-board-query{max-width:none}
  .bt-board-lanes{grid-auto-columns:minmax(181px,1fr);gap:9px}
  .bt-board-col{padding:8px}
  .bt-workspace .bt-task-tile{padding:12px}
  .bt-task-track{width:24px}
}
@container task-view (max-width:610px){
  .bt-board-page{gap:10px;padding-top:15px}
  .bt-board-top{gap:7px}
  .bt-board-top h2{font-size:18px;gap:6px}
  .bt-board-top .bt-board-scope{order:5;max-width:100%}
  .bt-board-top button.bt-board-primary{padding:6px 9px}
  .bt-board-views button{padding:4px;width:28px}
  .bt-board-filters,.bt-board-criteria{gap:6px}
  .bt-board-query{flex-basis:106px}
  .bt-board-filters button{padding:5px 8px}
  .bt-board-stats{gap:2px;display:grid;grid-template-columns:1fr 1fr;padding-bottom:8px}
  .bt-board-stats button{padding:4px 6px;justify-content:flex-start;gap:5px}
  .bt-board-stats button b{margin-left:auto}
  .bt-board-lanes{grid-auto-columns:minmax(212px,72cqi)}
  .bt-workspace .bt-task-tile.is-line{grid-template-columns:1fr 32% 22%;padding:9px 5px;gap:6px}
  .bt-task-tile.is-line .bt-task-track{display:none}
}
@container task-view (max-width:400px){
  .bt-board-top h2 span,.bt-board-top button.bt-board-primary svg{display:none}
  .bt-board-top button.bt-board-primary{font-size:12px}
  .bt-board-scroll{padding:16px}
  .bt-board-filters .bt-board-mine svg{display:none}
  .bt-board-pair{grid-template-columns:1fr}
}
@media (prefers-reduced-motion:reduce){.bt-workspace button{transition:none}}
`
