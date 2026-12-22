import {
  QueryDomainByDomainNameRequest,
  QueryTaskDetailListRequest,
  SaveBatchTaskForModifyingDomainDnsRequest
} from '@alicloud/domain20180129'
import { nsLiClean } from 'lib/dns/record.js'

const TASK_POLL_MS = 2000,
  TASK_POLL_MAX = 30,
  aliyunDomainNsSet = async (domain_client, domain, ns_li) => {
    const res = await domain_client.saveBatchTaskForModifyingDomainDns(
        new SaveBatchTaskForModifyingDomainDnsRequest({
          aliyunDns: false,
          domainName: [domain],
          domainNameServer: ns_li
        })
      ),
      task_no = res?.body?.taskNo
    if (!task_no) {
      throw new Error('Aliyun DNS modify task returned empty taskNo')
    }
    return task_no
  },
  aliyunTaskWait = async (domain_client, task_no) => {
    for (let i = 0; i < TASK_POLL_MAX; ++i) {
      const res = await domain_client.queryTaskDetailList(
          new QueryTaskDetailListRequest({
            taskNo: task_no,
            pageNum: 1,
            pageSize: 10
          })
        ),
        detail = res?.body?.data?.taskDetail?.[0]
      if (detail) {
        const {
          taskStatus: status,
          errorMsg: err_msg,
          failReason: reason
        } = detail
        if (status === 'EXECUTE_SUCCESS') return
        if (status === 'EXECUTE_FAILURE') {
          throw new Error(
            'Aliyun task ' +
              task_no +
              ' failed: ' +
              (err_msg || reason || status)
          )
        }
      }
      await Bun.sleep(TASK_POLL_MS)
    }
    throw new Error('Aliyun task ' + task_no + ' timed out')
  }

export const aliyunDomainNsLi = async (domain_client, domain) => {
    const res = await domain_client.queryDomainByDomainName(
      new QueryDomainByDomainNameRequest({ domainName: domain })
    )
    return nsLiClean(res?.body?.dnsList?.dns ?? [])
  },
  aliyunDomainNsUpdate = async (domain_client, domain, ns_li, onLog) => {
    const task_no = await aliyunDomainNsSet(domain_client, domain, ns_li)
    onLog?.('Aliyun NS update task submitted: ' + task_no)
    await aliyunTaskWait(domain_client, task_no)
    return task_no
  }
