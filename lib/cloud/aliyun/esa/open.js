import { configLoad } from 'lib/conf.js'
import api from '../esaApi.js'

export default async (file) => {
  const {
    default: [id, key]
  } = await configLoad(file)
  return api(id, key)
}
