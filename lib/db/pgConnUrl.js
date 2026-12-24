export default (origin) => {
  const { host, port = 5432, database, user, password } = origin
  return (
    'postgresql://' +
    encodeURIComponent(user) +
    ':' +
    encodeURIComponent(password) +
    '@' +
    host +
    ':' +
    port +
    '/' +
    encodeURIComponent(database) +
    '?sslmode=require'
  )
}
