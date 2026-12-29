"use strict";

// Run pixel analysis off the main thread so operator input and the panel heartbeat stay responsive.
importScripts("smart_trace.js", "smart_path.js");
self.onmessage = ({data: {image, options}}) => {
  try {
    const {strokes, mode, threshold} = SmartTrace.trace(image, options);
    if (!strokes.length) throw Error("未提取到笔画。请更换图片、切换提取方式或降低最短笔画长度。");
    const result = SmartPath.plan(strokes, {...options, imageWidth:image.width, imageHeight:image.height});
    if (!result.strokes.length) throw Error("没有可绘制的笔画，请减小简化容差。");
    self.postMessage({result, mode, threshold});
  } catch (error) {
    self.postMessage({error:error.message});
  }
};
