[] if we get a cache hit, we should not wait 5 seconds for the next call -> we didn't call the API hence we don't need to wait

[] We should detect if speech recognition is supported on the first page. If not supported, show a hover/annotation on the setting that says "try Chrome for speech recognition" and set the settings toggle to AI mode.

[] Can we make the local cache shared across browser instances for the same device?