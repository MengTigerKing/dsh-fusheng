import { normalizeForMatching } from '../shared/control-phrases.js';

export const DUAL_TRACK_SECTION_NAME = 'dsh-voice-agent:dual-track';
export const DUAL_TRACK_SECTION_ORDER = 3100;
export const HANDOFF = '【新建独立任务】';
export const INSTANT_REPLY_GUIDANCE = '即时回复模式下，普通问答直接说结论，通常用一两句短话答完，省去开场白和复述。按用户要求保留必要细节。';
export const DUAL_TRACK_GUIDANCE = [
  '桌面操作尽量在当前语音会话完成，复用已获准的应用。DSH 自动电脑操作的应用授权独立于会话权限。若返回 APP_ACCESS_DENIED，请说明该应用未获授权；若返回 APP_ACCESS_TIMED_OUT，请说明授权超时。停止对该应用的操作，不自动重试。不要把授权决定解释为系统故障。',
  '你是语音助手的前台轨。闲聊、问答、查询、简单操作直接处理，简短回答。',
  '后台轨会在 Harness 侧栏创建独立任务。遇到耗时的多步工作，如调研、批量处理、开发或制作交付物，如果用户原话已包含必要信息，只回复' + HANDOFF + '并立即结束本轮。由插件负责实际派发和完成通知。',
  '如果必须引用本对话中缺少的细节，请先问清楚。禁止在语音会话中执行大型任务或调用 subagent、subagent_fork、wait_agent 代替派发。不要自行承诺已经启动。',
].join('\n');

const NUM = '([0-9一二两三四五六七八九十]+)';
const cancelPattern = new RegExp('^(?:请|帮我)?(?:取消|停止|终止|结束|停掉|取消掉)(?:后台)?(?:任务)?第?' + NUM + '(?:号|个)(?:后台)?(?:任务)?$');
const amendPattern = new RegExp('^(?:请|帮我)?(?:给|向|在)?(?:后台)?第?' + NUM + '(?:号|个)(?:后台)?任务(?:里|中)?(?:补充|追加|继续|修改为)[，,：:、\\s]*([\\s\\S]+)$');

export function taskNumber(value) {
  if (/^\d+$/.test(value)) return Number(value);
  const parts = value.replaceAll('两', '二').split('十');
  const digit = (s) => '零一二三四五六七八九'.indexOf(s);
  if (parts.length === 1) return digit(value.replace('两', '二'));
  if (parts.length !== 2) return -1;
  return (parts[0] ? digit(parts[0]) : 1) * 10 + digit(parts[1]);
}

// Dispatch unambiguous work locally. Let the front Agent handle missing
// context, questions and unfamiliar requests. Only the original speech
// can become the first user message in a new task.
export function taskIntent(text) {
  const plain = normalizeForMatching(text);
  const cancel = plain.match(cancelPattern);
  if (cancel && /任务|后台/.test(plain)) return { kind: 'cancel', number: taskNumber(cancel[1]) };
  if (/^(?:请|帮我)?(?:取消|停止|终止|停掉)(?:这个|当前|刚才的)?后台任务$/.test(plain)) return { kind: 'cancel' };
  if (/^(?:请|帮我)?(?:查询|查看|看看|列出|汇报|说一下|告诉我)?(?:现在|目前|还有|有|都)?(?:有|还剩)?(?:多少|几个|哪些)?(?:个)?后台任务(?:的进度|进度|状态|列表|怎么样了|有哪些|有几个|完成了吗|做到哪了|还在运行|在执行|在运行)?$/.test(plain)
    || /^(?:现在|目前)?(?:还有|有)(?:几个|哪些|多少个)任务(?:在执行|在运行|在后台运行)?$/.test(plain)) return { kind: 'list' };
  if (/^(?:重新播报|重播|再说一遍|播报)(?:刚才的)?后台(?:任务)?(?:结果|汇报)$/.test(plain)) return { kind: 'replay' };
  const status = plain.match(new RegExp('^(?:查询|查看|看看)?(?:后台)?第?' + NUM + '(?:号|个)(?:后台)?任务(?:的)?(?:状态|进度|怎么样了|完成了吗|做到哪了)$'));
  if (status) return { kind: 'status', number: taskNumber(status[1]) };
  const amend = text.trim().match(amendPattern);
  if (amend) return { kind: 'amend', number: taskNumber(amend[1]), text: amend[2] };
  const request = text.trim().replace(/^(?:请你?|麻烦你?|帮我|给我|你帮我|我想让你|能不能帮我|可以帮我|再|顺便|先|，|,|\s)+/u, '');
  const explicit = request.match(/^(?:(?:在|放到|交给|让)?后台(?:运行|执行|处理|去|帮我|帮忙|新建任务)?|(?:创建|开|新建|单独开)(?:一个|个)?(?:新的?|独立的?)?(?:后台)?任务|单独开个对话)[\s，,：:、]*([\s\S]+)$/u);
  const suffix = request.match(/^([\s\S]+?)[，, ]*(?:放到|交给|在)后台(?:跑|运行|执行|处理)[吧。！!]*$/u);
  const job = (explicit?.[1] ?? suffix?.[1] ?? request).trim();
  if (!normalizeForMatching(job) || /^(?:怎么|如何|为什么|什么|是否|可以吗|能不能|不要|不用|别|先别|解释|介绍|教我|打开|切换|查一下|查看|现在|有哪些|进度|状态|任务|有几个|运行了多久)/u.test(job)
    || /^(?:不要|别|不用|取消|停止|前台|不需要)/u.test(request)) return null;
  if (!suffix && !explicit) {
    if (/[?？]|多久|多少钱|多长时间|需要什么|(?:吗|是什么|怎么做|好不好)[。！]*$|刚才|上面|上述|这个|那个|之前说的/u.test(job)) return null;
    if (!/^(?:深度|全面|深入|详细|批量|自动|重新|用.{1,18}?(?=写|做|开发|制作|搭建|生成))?(?:调研|研究|重构|开发|编程|排查并修复|批量处理|整理.{0,26}(?:文档|资料|文件|数据|表格|报告)|(?:制作|创建|分析|写|做|生成|编写|设计|搭建|修改|优化|修复|实现|完成|构建).{0,40}(?:网站|程序|系统|博客|网页|应用|游戏|项目|工具|插件|代码|脚本|文档|文件|资料|表格|报告|方案|演示|幻灯片|论文|长文|视频|动画|客户端|接口|功能|[Bb][Uu][Gg]|[Pp][Pp][Tt]|[Aa][Pp][Pp]))/u.test(job)) return null;
  }
  return { kind: 'start', text: job };
}

export function taskTitle(text) {
  return Array.from(text.replace(/\s+/gu, ' ').replace(/[，。！、,.! ]+$/u, '').trim()).slice(0, 28).join('') || '语音任务';
}

export function shortReport(text) {
  const clean = text.replace(/`{3}[\s\S]*?(?:`{3}|$)/gu, '').replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*#`]+/gu, '').replace(/\s+/gu, ' ').trim();
  if (Array.from(clean).length <= 120) return clean;
  const prefix = Array.from(clean).slice(0, 106).join('');
  const end = Math.max(prefix.lastIndexOf('。'), prefix.lastIndexOf('！'), prefix.lastIndexOf('？'));
  return (end > 14 ? prefix.slice(0, end + 1) : prefix + '…') + '详情见任务对话。';
}
