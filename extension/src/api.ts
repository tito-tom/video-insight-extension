import type {
  BackendApiResponse,
  ModelsListResponse,
  WindowAnalyzePayload,
  WindowResultOut,
} from "./types";

export async function checkBackendHealth(): Promise<
  BackendApiResponse<{ status: string }>
> {
  return (await chrome.runtime.sendMessage({
    type: "BACKEND_HEALTH",
  })) as BackendApiResponse<{ status: string }>;
}

export async function fetchModels(): Promise<
  BackendApiResponse<ModelsListResponse>
> {
  return (await chrome.runtime.sendMessage({
    type: "BACKEND_LIST_MODELS",
  })) as BackendApiResponse<ModelsListResponse>;
}

export async function analyzeWindow(
  payload: WindowAnalyzePayload
): Promise<BackendApiResponse<WindowResultOut>> {
  return (await chrome.runtime.sendMessage({
    type: "BACKEND_ANALYZE_WINDOW",
    payload,
  })) as BackendApiResponse<WindowResultOut>;
}
