import { acs3Call } from './sign.js'

const HOST = 'esa.cn-hangzhou.aliyuncs.com',
  VERSION = '2024-09-10'

export default (ak, sk) =>
  (action, param_li, method = 'GET') =>
    method === 'FORM'
      ? acs3Call(ak, sk, HOST, action, VERSION, param_li)
      : acs3Call(ak, sk, HOST, action, VERSION, [], method, param_li)
