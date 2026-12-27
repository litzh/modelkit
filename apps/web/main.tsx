import { createRoot } from 'react-dom/client'
import { Debugger } from '../../src/ui/Debugger.tsx'
import '../../src/ui/style.css'
import './style.css'

createRoot(document.getElementById('root')!).render(<Debugger />)
