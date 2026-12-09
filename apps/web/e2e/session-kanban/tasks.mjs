const data = { data: [] };
const refetch = () => fetch('/fixture/tasks');

export function useTasks() {
  return { data, refetch };
}

export function useUpdateTaskStatus() {
  return { mutateAsync: async () => { throw new Error('Fixture is read-only'); } };
}
