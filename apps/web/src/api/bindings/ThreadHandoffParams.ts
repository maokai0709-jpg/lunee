// This file mirrors crates/lunee-proto/src/rpc.rs ThreadHandoffParams.
import type { ContentBlock } from "./ContentBlock";

export type ThreadHandoffParams = {
  fromThreadId: string;
  agentId: string;
  content: Array<ContentBlock>;
  options: { [key in string]: string };
  clientMessageId?: string;
  recoverOnly?: boolean;
};
