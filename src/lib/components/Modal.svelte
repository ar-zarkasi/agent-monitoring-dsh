<script lang="ts">
  import { onMount } from 'svelte';
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { t } from '../i18n';
  let { title, eyebrow, onclose, busy = false, children }: {
    title: string; eyebrow?: string; onclose?: () => void; busy?: boolean; children: Snippet;
  } = $props();
  let dialog: HTMLDialogElement;
  onMount(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    return () => { dialog.close(); previous?.focus(); };
  });
  function backdrop(event: MouseEvent) {
    if (event.target !== dialog || busy || !onclose) return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onclose();
  }
</script>
<dialog bind:this={dialog} aria-labelledby="modal-title" oncancel={(event) => { event.preventDefault(); if (!busy) onclose?.(); }} onclick={backdrop} onkeydown={() => {}}>
  <header class="modal-header row">
    <div>{#if eyebrow}<p class="eyebrow">{eyebrow}</p>{/if}<h2 id="modal-title">{title}</h2></div>
    {#if onclose}<button class="icon-button push" aria-label={t.close} disabled={busy} onclick={onclose}><Icon name="close"/></button>{/if}
  </header>
  {@render children()}
</dialog>
<style>
  dialog {width:min(620px,calc(100vw - 32px));max-height:calc(100dvh - 48px);padding:0;border:1px solid var(--edge);border-radius:var(--radius-lg);color:var(--ink);background:var(--panel-solid);box-shadow:0 28px 100px #0007;overflow:auto}
  dialog::backdrop {background:#06080bb8;backdrop-filter:blur(4px)}
  dialog[open] {animation:dialog-enter var(--motion-panel) var(--ease-enter) both}
  dialog[open]::backdrop {animation:backdrop-enter var(--motion-panel) var(--ease-ui) both}
  @keyframes dialog-enter {from {opacity:0;transform:translateY(10px)}to {opacity:1;transform:translateY(0)}}
  @keyframes backdrop-enter {from {opacity:0}to {opacity:1}}
  .modal-header {padding:var(--space-6);border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--panel-solid);z-index:2}
  h2 {font-size:21px;letter-spacing:-.5px}.eyebrow {margin:0 0 7px}
</style>
