import { Icon } from '@chakra-ui/react';
import { MdHome, MdTableChart } from 'react-icons/md';

// Admin Imports
import MainDashboard from 'views/admin/default';
import DataPage from 'views/admin/data';

const routes = [
	{
		name: 'Dashboard',
		layout: '/admin',
		path: '/default',
		icon: <Icon as={MdHome} width='20px' height='20px' color='inherit' />,
		component: <MainDashboard />
	},
	{
		name: 'Data',
		layout: '/admin',
		path: '/data',
		icon: <Icon as={MdTableChart} width='20px' height='20px' color='inherit' />,
		component: <DataPage />
	}
];

export default routes;
