import './assets/css/App.css';
import { Routes, Route, Navigate } from 'react-router-dom';
import AdminLayout from './layouts/admin';
import { ChakraProvider } from '@chakra-ui/react';
import initialTheme from './theme/theme';
import { useState } from 'react';

export default function Main() {
	// eslint-disable-next-line
	const [currentTheme, setCurrentTheme] = useState(initialTheme);
	return (
		<ChakraProvider theme={currentTheme}>
			<Routes>
				<Route path='admin/*' element={<AdminLayout theme={currentTheme} setTheme={setCurrentTheme} />} />
				<Route path='/' element={<Navigate to='/admin' replace />} />
			</Routes>
		</ChakraProvider>
	);
}
