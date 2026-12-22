const runUnsafe = (sql, text, param_li) =>
  param_li ? sql.unsafe(text, param_li) : sql.unsafe(text)

export const pgQ = (sql, text, param_li) =>
    runUnsafe(sql, text, param_li).values(),
  pgOne = async (sql, text, param_li) => (await pgQ(sql, text, param_li))[0],
  pgOne0 = async (sql, text, param_li) =>
    (await pgQ(sql, text, param_li))[0]?.[0],
  pgE = async (sql, text, param_li) => {
    await runUnsafe(sql, text, param_li)
  },
  pgTx = (sql, fn) => sql.begin((sub) => fn(sub)),
  pgTag =
    (sql) =>
    (...arg_li) =>
      sql(...arg_li).values()
