// Do not pass arbitrary provider names, messages or connection strings to logs.
export default (err) =>
  typeof err?.code === 'string' && /^[A-Z0-9_]{2,36}$/.test(err.code)
    ? err.code
    : err instanceof TypeError
      ? 'TYPE_ERROR'
      : 'ERROR'
