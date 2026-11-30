declare module 'dingtalk-jsapi' {
  interface DingTalkEnv {
    platform: string;
  }

  interface DingTalkJsApi {
    env?: DingTalkEnv;
    ready: (cb: () => void) => void;
    error: (cb: (err: unknown) => void) => void;
    runtime: {
      permission: {
        requestAuthCode: (params: {
          corpId: string;
          onSuccess?: (res: { code: string }) => void;
          onFail?: (err: unknown) => void;
        }) => Promise<{ code: string }> | void;
      };
    };
  }

  const dd: DingTalkJsApi;
  export default dd;
}
