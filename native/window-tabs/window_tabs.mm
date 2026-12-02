// Reads a window's native tab state for the Electron main process. Electron can add and move tabs but reports
// nothing about them, so a tab the writer drags between windows by hand is invisible to it. AppKit knows: this
// asks it. Must be called on the main thread, which is where Electron runs main-process JavaScript.
#import <AppKit/AppKit.h>
#include <node_api.h>

// tabState(handle: Buffer from BrowserWindow.getNativeWindowHandle()) -> { tabs: number, barVisible: boolean } | null
static napi_value TabState(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_get_null(env, &result);
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) return result;
  void *data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, argv[0], &data, &length) != napi_ok || length < sizeof(void *)) return result;
  NSView *view = (__bridge NSView *)(*(void **)data);
  if (![view isKindOfClass:[NSView class]]) return result;
  NSWindow *window = view.window;
  if (!window) return result;
  NSArray<NSWindow *> *tabbed = window.tabbedWindows;
  NSWindowTabGroup *group = window.tabGroup;
  napi_value tabs, visible;
  napi_create_uint32(env, (uint32_t)(tabbed ? tabbed.count : 1), &tabs);
  napi_get_boolean(env, group ? group.isTabBarVisible : false, &visible);
  napi_create_object(env, &result);
  napi_set_named_property(env, result, "tabs", tabs);
  napi_set_named_property(env, result, "barVisible", visible);
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "tabState", NAPI_AUTO_LENGTH, TabState, nullptr, &fn);
  napi_set_named_property(env, exports, "tabState", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
