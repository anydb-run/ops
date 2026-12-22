// PGlite speaks the same unsafe().values() / begin() surface as the Worker binding.
const sqlWrap = (db) => ({
  unsafe: (text, args = []) => {
    const p = db.query(text, args, { rowMode: 'array' })
    p.values = async () => (await p).rows
    return p
  },
  begin: (fn) => db.transaction((tx) => fn(sqlWrap(tx)))
})

export default sqlWrap
