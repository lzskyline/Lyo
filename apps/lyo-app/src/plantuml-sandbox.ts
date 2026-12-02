import { servePlantUmlSandbox } from "../../../packages/diagrams/src/plantuml-protocol";
import { renderPlantUml } from "../../../packages/diagrams/src/plantuml-runtime";
import { plantUmlWasmBytes } from "../../../packages/diagrams/src/plantuml-wasm";

servePlantUmlSandbox(window, (source, dark) =>
  renderPlantUml(source, dark, plantUmlWasmBytes),
);
