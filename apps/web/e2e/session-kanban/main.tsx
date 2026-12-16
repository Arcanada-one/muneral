import { createRoot } from 'react-dom/client';
import { Providers } from '../../app/providers';
import { KanbanBoard } from '../../components/kanban/KanbanBoard';

createRoot(document.getElementById('root')!).render(
  <Providers>
    <KanbanBoard projectId="fixture-project" wsSlug="fixture-workspace" projSlug="fixture-project" />
  </Providers>,
);
