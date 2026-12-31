import { isDeepStrictEqual } from 'node:util'
import build from 'lib/cdn/edge/redirect.js'

export default async ([client, ZoneId], host, apply, except_li = []) => {
  const Name = 'ops-apex-redirect',
    Remark = 'ops-site wildcard redirect',
    Content = await build(
      import.meta.dirname + '/edge/apex.js',
      'iife',
      host,
      except_li
    ),
    { Functions, TotalCount } = await client.DescribeFunctions({
      ZoneId,
      Limit: 100
    }),
    [fn, duplicate] = Functions.filter(
      (r) => r.Name === Name || r.Name.startsWith(Name + '-' + ZoneId + '-')
    ),
    { FunctionRules } = await client.DescribeFunctionRules({ ZoneId }),
    [rule, repeated] = FunctionRules.filter((r) => r.Remark === Remark),
    RuleConditions = [
      { Target: 'host', Operator: 'equal', Values: ['*.' + host] }
    ],
    FunctionRuleConditions = [{ RuleConditions }]
  if (
    TotalCount !== Functions.length ||
    duplicate ||
    repeated ||
    (fn && fn.Remark !== Remark) ||
    (rule && rule.FunctionId !== fn?.FunctionId)
  )
    throw Error('Unexpected EdgeOne function ownership')
  if (!apply) return
  const { FunctionId } =
    fn ?? (await client.CreateFunction({ ZoneId, Name, Content, Remark }))
  if (fn && fn.Content !== Content)
    await client.ModifyFunction({ ZoneId, FunctionId, Content })
  const config = {
    ZoneId,
    FunctionRuleConditions,
    FunctionId,
    TriggerType: 'direct',
    Remark
  }
  if (!rule) await client.CreateFunctionRule(config)
  else if (
    !isDeepStrictEqual(
      JSON.parse(
        JSON.stringify(rule.FunctionRuleConditions, (_, v) => v ?? undefined)
      ),
      FunctionRuleConditions
    )
  )
    await client.ModifyFunctionRule({ ...config, RuleId: rule.RuleId })
}
