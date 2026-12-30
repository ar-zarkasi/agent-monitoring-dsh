<script lang="ts">
  const paths = {
    activity:'M2 12h5l3-9 4 18 3-9h5', close:'M6 6l12 12M6 18L18 6',
    refresh:'M20 5v6h-6M4 19v-6h6M20 11A8 8 0 0 0 5 8M4 13a8 8 0 0 0 15 3',
    settings:'M10 2h4l.7 2.6 2 .9 2.5-1.1 2.1 3.5-1.9 2v4.2l1.9 2-2.1 3.5-2.5-1.1-2 .9L14 22h-4l-.7-2.6-2-.9-2.5 1.1-2.1-3.5 1.9-2V9.9l-1.9-2 2.1-3.5 2.5 1.1 2-.9Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
    network:'M9 3h6v6H9zM3 16h6v5H3zM15 16h6v5h-6zM12 9v4M6 16v-3h12v3'
  };
  let {name,size=18}:{name:keyof typeof paths;size?:number}=$props();
</script>
<svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" fill="none" aria-hidden="true"><path d={paths[name]}/></svg>
