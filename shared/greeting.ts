export function isStandaloneGreeting(text: string): boolean {
  return /^(?:你好(?:呀|啊)?|您好|大家好|你们好|早上好|下午好|晚上好|早安|嗨|在吗|hi|hello|hey)[\s!?！？。．.…~～👋]*$/iu.test(text.trim());
}
