import axios from 'axios'

const api = axios.create({ baseURL: '/api', withCredentials: true, timeout: 10000 })

export const getSystemVersion = async () => (await api.get('/system/version')).data.data

export const startSystemUpdate = async () => {
  const response = await api.post('/system/update', {}, { timeout: 30000 })
  return response.data.data
}

export const getUpdateStatus = async () => (await api.get('/system/update/status')).data.data

export const getIssues = async signal => (await api.get('/system/issues', { signal })).data.data

export const runRecoveryDrill = async () =>
  (await api.post('/system/recovery/drill', {}, { timeout: 600000 })).data.data
