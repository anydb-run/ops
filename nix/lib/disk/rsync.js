// Do not import the checkout's directory modes or timestamps into /.
// Linux cannot chmod symlinks. Reconcile execute bits on regular files only.
export const diskSyncPasses = (del = false) => {
  const copy = [
      '-rltD',
      '--no-perms',
      '--omit-dir-times',
      '--checksum',
      '--itemize-changes'
    ],
    executables = [
      '-rE',
      '--no-links',
      '--existing',
      '--size-only',
      '--info=nonreg0',
      '--itemize-changes'
    ]
  if (del) copy.push('--delete')
  return [copy, executables]
}
