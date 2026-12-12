<script lang="ts">
  import type { ComponentProps } from "svelte";
  import SessionStatusBar from "../SessionStatusBar.svelte";

  let props = $state<ComponentProps<typeof SessionStatusBar>>({});
  export function update(next: ComponentProps<typeof SessionStatusBar>) {
    props = next;
  }
</script>

<SessionStatusBar {...props} />
