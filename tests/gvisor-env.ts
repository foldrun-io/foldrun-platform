// Importing this sets the RuntimeClass the pod builders now require (FOL-237:
// a pod is never built without one). A test of the refusal itself deletes it.
process.env.FOLDRUN_RUNNER_RUNTIME ??= "gvisor";
