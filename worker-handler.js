function handlePortauSolve({ data }) {
  try {
    const solver = createPortauSolver(createPortauModel());
    const result = solver.solve(data.input, {
      ...data.options,
      progress: (progress, stage) => self.postMessage({ progress, stage }),
    });
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ result: { error: error.message } });
  }
}
